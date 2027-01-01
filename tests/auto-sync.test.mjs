import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AUTO_SYNC_DEFAULTS,
  AutoSyncError,
  createAutoSyncController,
  normalizeAutoSyncConfig,
  readAutoSyncConfig,
  sourceActivitySnapshot,
  writeAutoSyncConfig,
} from '../src/auto-sync.js'
import { LinkClient } from '../src/link-client.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { createInitialRoleState } from '../src/role-state.js'

function controllerHarness({
  role = { state: 'active', owner: 'source', generation: 1 },
  targetEnabled = true,
  performSyncImpl = null,
} = {}) {
  let currentNow = 0
  let targetEnabledValue = targetEnabled
  let targetFlowGatesValue = null
  let roleValue = { ...role }
  let snapshot = {
    signature: 'sig1',
    stagingSignature: 'staging-sig1',
    workspaceSignature: 'workspace-sig1',
    dshFiles: 2,
    workspaceFiles: 3,
    workspaces: 1,
    ok: true,
    issues: [],
    generatedAt: new Date(0).toISOString(),
  }
  const calls = []
  const heartbeats = []
  const logs = []
  let snapshotCalls = 0
  const controller = createAutoSyncController({
    initialConfig: { enabled: true, pollMs: 3000, quietMs: 10000 },
    collectSnapshot: async () => {
      snapshotCalls += 1
      return { ...snapshot }
    },
    getRole: async () => roleValue,
    isConfigured: () => true,
    isBusy: () => false,
    performSync: async ({ parts, reason }) => {
      calls.push({ parts: [...parts], reason })
      if (performSyncImpl) return performSyncImpl({ parts, reason })
      return {
        parts: Object.fromEntries(parts.map(key => [
          key,
          { ok: true, targetUpdatedAt: key === 'staging' ? 'target-staging-1' : 'target-workspace-1' },
        ])),
        summary: {
          sessions: 3,
          workspaceFiles: { files: 4 },
          delta: { sessions: { added: 0, appended: 1 }, attachments: { addedObjects: 0 }, workspaceChanged: false },
        },
      }
    },
    sendHeartbeat: async payload => {
      heartbeats.push(payload)
      return { startupGuard: null, autoSyncEnabled: targetEnabledValue, flowGates: targetFlowGatesValue }
    },
    log: async (event, message, details) => {
      logs.push({ event, message, details })
    },
    now: () => new Date(currentNow),
  })
  return {
    controller,
    calls,
    heartbeats,
    logs,
    get snapshotCalls() {
      return snapshotCalls
    },
    setNow(ms) {
      currentNow = ms
    },
    setSnapshot(patch) {
      snapshot = { ...snapshot, ...patch }
    },
    setRole(next) {
      roleValue = { ...next }
    },
    setTargetEnabled(value) {
      targetEnabledValue = value
    },
    setFlowGates(value) {
      targetFlowGatesValue = value
    },
  }
}

test('auto-sync config defaults to disabled and validates persisted values', async t => {
  assert.equal(AUTO_SYNC_DEFAULTS.enabled, false)
  assert.deepEqual(normalizeAutoSyncConfig({}), { enabled: false, pollMs: 3000, quietMs: 10000 })
  assert.throws(() => normalizeAutoSyncConfig({ enabled: 'yes' }), error => error instanceof AutoSyncError && error.code === 'auto_sync_config_invalid')
  assert.throws(() => normalizeAutoSyncConfig({ pollMs: 100 }), error => error.code === 'auto_sync_config_invalid')
  assert.throws(() => normalizeAutoSyncConfig({ quietMs: 10 }), error => error.code === 'auto_sync_config_invalid')

  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-config-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.deepEqual(await readAutoSyncConfig(root), { enabled: false, pollMs: 3000, quietMs: 10000 })
  const saved = await writeAutoSyncConfig(root, { enabled: true, pollMs: 2000, quietMs: 5000 })
  assert.deepEqual(saved, { enabled: true, pollMs: 2000, quietMs: 5000 })
  assert.deepEqual(await readAutoSyncConfig(root), { enabled: true, pollMs: 2000, quietMs: 5000 })
  const file = await readFile(path.join(root, 'auto-sync.json'), 'utf8')
  assert.equal(JSON.parse(file).schema, 'dsh-warm-standby/auto-sync@1')

  await writeFile(path.join(root, 'auto-sync.json'), JSON.stringify({ enabled: 'yes', pollMs: 1, quietMs: 2 }), 'utf8')
  assert.deepEqual(await readAutoSyncConfig(root), { enabled: false, pollMs: 3000, quietMs: 10000 })
})

test('activity snapshot changes on workspace file changes and respects optional directories', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-activity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, '.dsh')
  const workspaceDir = path.join(root, 'workspace')
  await mkdir(path.join(dshHome, 'sessions'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await mkdir(path.join(workspaceDir, '_work'), { recursive: true })
  await writeFile(path.join(workspaceDir, 'hello.txt'), 'one', 'utf8')
  await writeFile(path.join(workspaceDir, '_work', 'optional.txt'), 'optional', 'utf8')

  const workspaces = [{ id: 'w1', title: 'Demo', path: workspaceDir }]
  const first = await sourceActivitySnapshot({ dshHome, workspaces })
  assert.equal(first.ok, true)
  assert.equal(first.workspaceFiles, 1)
  assert.equal(first.workspaces, 1)
  assert.match(first.signature, /^[a-f0-9]{64}$/)

  const withOptional = await sourceActivitySnapshot({
    dshHome,
    workspaces,
    selectedOptionals: ['w1::_work'],
  })
  assert.equal(withOptional.workspaceFiles, 2)
  assert.notEqual(withOptional.workspaceSignature, first.workspaceSignature)

  await writeFile(path.join(workspaceDir, 'hello.txt'), 'one-two', 'utf8')
  const changed = await sourceActivitySnapshot({ dshHome, workspaces })
  assert.equal(changed.workspaceFiles, 1)
  assert.notEqual(changed.workspaceSignature, first.workspaceSignature)
  assert.equal(changed.stagingSignature, first.stagingSignature)
  assert.notEqual(changed.signature, first.signature)
})

test('controller waits for a quiet window, syncs changed parts and syncs only the changed part later', async () => {
  const h = controllerHarness()
  let status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  assert.equal(status.reason, 'quiet_window')
  assert.equal(h.calls.length, 0)

  h.setNow(5000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  h.setNow(11000)
  status = await h.controller.tickOnce()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].parts, ['staging', 'workspaceFiles'])
  assert.equal(status.state, 'synced')
  assert.equal(status.synced, true)
  assert.equal(status.parts.staging.targetUpdatedAt, 'target-staging-1')
  assert.equal(status.parts.workspaceFiles.targetUpdatedAt, 'target-workspace-1')
  const syncedHeartbeat = h.heartbeats.at(-1)
  assert.equal(syncedHeartbeat.activity.drained, true)
  assert.equal(syncedHeartbeat.sync.synced, true)
  assert.equal(syncedHeartbeat.sync.stagingUpdatedAt, 'target-staging-1')
  assert.equal(syncedHeartbeat.sync.workspaceFilesUpdatedAt, 'target-workspace-1')
  assert.equal(syncedHeartbeat.autoSync.enabled, true)
  assert.ok(h.logs.some(entry => entry.event === 'auto_sync.complete'))

  h.setSnapshot({ signature: 'sig2', workspaceSignature: 'workspace-sig2', workspaceFiles: 4 })
  h.setNow(12000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  assert.equal(h.calls.length, 1)
  h.setNow(23000)
  status = await h.controller.tickOnce()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.calls[1].parts, ['workspaceFiles'])
  assert.equal(status.state, 'synced')
  assert.equal(status.parts.staging.signature, 'staging-sig1')
  assert.equal(status.parts.workspaceFiles.signature, 'workspace-sig2')
})

test('controller pauses when the source is not an active writer or the target switch is off', async () => {
  const h = controllerHarness()
  h.setNow(0)
  await h.controller.tickOnce()
  h.setNow(11000)
  let status = await h.controller.tickOnce()
  assert.equal(status.state, 'synced')
  assert.equal(h.calls.length, 1)

  h.setRole({ state: 'fenced', owner: 'source', generation: 2 })
  h.setSnapshot({ signature: 'sig2', stagingSignature: 'staging-sig2' })
  h.setNow(12000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'paused')
  assert.equal(status.reason, 'source_not_active')
  h.setNow(30000)
  status = await h.controller.tickOnce()
  assert.equal(status.reason, 'source_not_active')
  assert.equal(h.calls.length, 1)
  assert.equal(status.heartbeat.lastError, null)
  assert.equal(h.heartbeats.at(-1).sync.synced, false)

  h.setRole({ state: 'active', owner: 'source', generation: 3 })
  h.setTargetEnabled(false)
  h.setNow(31000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'paused')
  assert.equal(status.reason, 'target_auto_sync_disabled')
  assert.equal(status.targetAutoSyncEnabled, false)
  assert.equal(h.calls.length, 1)
  h.setNow(45000)
  status = await h.controller.tickOnce()
  assert.equal(status.reason, 'target_auto_sync_disabled')
  assert.equal(h.calls.length, 1)
})

test('controller disabled by default does not auto-push but manual run still syncs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-disabled-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const h = controllerHarness({ targetEnabled: true })
  const status = await h.controller.configure({ enabled: false })
  assert.equal(status.state, 'disabled')
  h.setNow(5000)
  await h.controller.tickOnce()
  h.setNow(20000)
  await h.controller.tickOnce()
  assert.equal(h.calls.length, 0)
  assert.equal(h.snapshotCalls, 0)
  const manual = await h.controller.runNow()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].reason, 'manual')
  assert.equal(manual.state, 'disabled')
  assert.equal(manual.synced, true)
  assert.equal(manual.lastResult.reason, 'manual')
  assert.ok(manual.lastSyncAt)
  assert.ok(h.snapshotCalls > 0)
})

test('controller records a failed sync and respects retry backoff', async () => {
  let fail = true
  const h = controllerHarness({
    performSyncImpl: async ({ parts }) => {
      if (fail) throw new AutoSyncError('simulated_failure', '模拟同步失败')
      return {
        parts: Object.fromEntries(parts.map(key => [key, { ok: true, targetUpdatedAt: `${key}-ok` }])),
        summary: null,
      }
    },
  })
  await h.controller.tickOnce()
  h.setNow(11000)
  let status = await h.controller.tickOnce()
  assert.equal(status.state, 'error')
  assert.equal(status.lastError.code, 'simulated_failure')
  assert.equal(h.calls.length, 1)
  assert.equal(h.heartbeats.at(-1).sync.synced, false)
  h.setNow(12000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'error')
  assert.equal(h.calls.length, 1)
  fail = false
  h.setNow(27000)
  status = await h.controller.tickOnce()
  assert.equal(h.calls.length, 2)
  assert.equal(status.state, 'synced')
  assert.equal(status.lastError, null)
})

test('receiver reports its auto-sync switch and accepts encrypted source-status heartbeats', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  await mkdir(stateDir, { recursive: true })
  const linkKey = randomBytes(32)
  const received = []
  const startupGuard = {
    noteSourceStatus: async payload => {
      received.push(payload)
      return payload
    },
    getStatus: () => ({ state: 'dsh_stopped', ready: false }),
  }
  const server = createReceiverServer({ stateDir, linkKey, startupGuard })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const client = new LinkClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: linkKey })
  const payload = {
    generatedAt: new Date().toISOString(),
    pollMs: 3000,
    quietMs: 10000,
    sourceRole: createInitialRoleState('source'),
    activity: { drained: false, quietForMs: 0, dshFiles: 1, workspaceFiles: 2, workspaces: 1, ok: true },
    autoSync: { enabled: false, state: 'disabled', lastSyncAt: null, lastAttemptAt: null, lastError: null },
    sync: { synced: false, stagingUpdatedAt: null, workspaceFilesUpdatedAt: null, completedAt: null },
  }
  const first = await client.reportSourceStatus(payload)
  assert.equal(first.ok, true)
  assert.equal(first.autoSyncEnabled, false)
  assert.deepEqual(first.startupGuard, { state: 'dsh_stopped', ready: false })
  assert.equal(received.length, 1)
  assert.equal(received[0].pollMs, 3000)

  await writeAutoSyncConfig(stateDir, { enabled: true })
  const second = await client.reportSourceStatus(payload)
  assert.equal(second.autoSyncEnabled, true)
  assert.equal(received.length, 2)
})

test('receiver status payload exposes the target auto-sync switch and source heartbeat', async t => {
  const { createReceiverUiServer } = await import('../src/receiver-ui-server.js')
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-target-status-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const stagingDir = path.join(root, 'staging')
  await mkdir(stateDir, { recursive: true })
  await mkdir(stagingDir, { recursive: true })
  const startupGuard = {
    getStatus: () => ({ state: 'dsh_stopped', ready: false }),
    getHeartbeat: () => ({ autoSync: { enabled: true } }),
  }
  const server = createReceiverUiServer({ stateDir, stagingDir, linkPort: 43170, startupGuard })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  let status = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(status.autoSync.enabled, false)
  assert.equal(status.autoSync.sourceEnabled, true)
  assert.equal(status.startupGuard.state, 'dsh_stopped')

  const set = await fetch(`${baseUrl}/api/target/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  })
  assert.equal(set.status, 200)
  assert.equal((await set.json()).enabled, true)
  status = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(status.autoSync.enabled, true)
  const invalid = await fetch(`${baseUrl}/api/target/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: 'yes' }),
  })
  assert.equal(invalid.status, 400)
})

test('controller waits while a DSH turn is active even when no data changes', async () => {
  const h = controllerHarness()
  h.setSnapshot({
    sessionActivity: {
      ok: true,
      busy: true,
      reason: 'active-turn',
      sessions: 1,
      activeTurns: 1,
      runningJobs: 0,
    },
  })
  let status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  assert.equal(status.reason, 'dsh_busy')
  assert.equal(status.activity.busy, true)
  assert.equal(status.activity.activeTurns, 1)
  assert.equal(status.sessionActivity.busy, true)
  assert.match(status.message, /进行中的回合/)
  const busyHeartbeat = h.heartbeats.at(-1)
  assert.equal(busyHeartbeat.activity.drained, false)
  assert.equal(busyHeartbeat.activity.busy, true)
  assert.equal(busyHeartbeat.activity.activeTurns, 1)
  assert.equal(h.calls.length, 0)

  h.setNow(15000)
  status = await h.controller.tickOnce()
  assert.equal(status.reason, 'dsh_busy')
  assert.equal(h.calls.length, 0)

  h.setSnapshot({
    sessionActivity: {
      ok: true,
      busy: false,
      reason: 'idle',
      sessions: 1,
      activeTurns: 0,
      runningJobs: 0,
    },
  })
  h.setNow(16000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  assert.equal(status.reason, 'quiet_window')
  assert.equal(h.calls.length, 0)
  h.setNow(25000)
  status = await h.controller.tickOnce()
  assert.equal(status.state, 'waiting')
  assert.equal(h.calls.length, 0)
  h.setNow(27000)
  status = await h.controller.tickOnce()
  assert.equal(h.calls.length, 1)
  assert.equal(status.state, 'synced')
  assert.equal(h.heartbeats.at(-1).activity.busy, false)
  assert.equal(h.heartbeats.at(-1).activity.drained, true)
})

test('controller pauses automatic and manual sync when the target reports a stage lock', async () => {
  const h = controllerHarness()
  h.setFlowGates({
    stage06Started: true,
    actions: {
      autoSync: {
        locked: true,
        code: 'stage_locked',
        message: '目标端已有写入记录，自动同步已暂停。',
      },
    },
  })
  let status = await h.controller.tickOnce()
  assert.equal(status.state, 'paused')
  assert.equal(status.reason, 'target_flow_locked')
  assert.equal(status.targetFlowGates.actions.autoSync.locked, true)
  assert.equal(h.calls.length, 0)
  assert.equal(h.heartbeats.at(-1).autoSync.enabled, true)

  await assert.rejects(
    () => h.controller.runNow(),
    error => error instanceof AutoSyncError && error.code === 'stage_locked',
  )
  assert.equal(h.calls.length, 0)

  h.setFlowGates(null)
  status = await h.controller.tickOnce()
  assert.equal(status.reason, 'quiet_window')
})
