import assert from 'node:assert/strict'
import test from 'node:test'
import { createTargetStartupGuard } from '../src/target-startup-guard.js'

function heartbeatPayload(overrides = {}) {
  return {
    generatedAt: '2027-01-01T00:00:00.000Z',
    pollMs: 3000,
    quietMs: 10000,
    sourceRole: { state: 'fenced', owner: 'source', generation: 3 },
    activity: {
      drained: true,
      quietForMs: 12000,
      dshFiles: 2,
      workspaceFiles: 3,
      workspaces: 1,
      ok: true,
    },
    autoSync: { enabled: true, state: 'synced', lastSyncAt: '2027-01-01T00:00:00.000Z' },
    sync: {
      synced: true,
      stagingUpdatedAt: 's1',
      workspaceFilesUpdatedAt: 'w1',
      completedAt: '2027-01-01T00:00:00.000Z',
    },
    ...overrides,
  }
}

function guardHarness(overrides = {}) {
  let currentNow = 1_000_000
  let processCount = 0
  let role = { state: 'active', owner: 'target', generation: 2 }
  const logs = []
  const guard = createTargetStartupGuard({
    readRole: async () => role,
    probe: async () => ({ dshProcessCount: processCount }),
    readLocalStagingUpdatedAt: async () => 's1',
    readLocalWorkspaceFilesUpdatedAt: async () => 'w1',
    now: () => new Date(currentNow),
    sleep: async () => {},
    confirmDelayMs: 1,
    log: async (event, message, details) => {
      logs.push({ event, message, details })
    },
    ...overrides,
  })
  return {
    guard,
    logs,
    setNow(ms) {
      currentNow = ms
    },
    setProcessCount(value) {
      processCount = value
    },
    setRole(next) {
      role = next
    },
  }
}

test('guard reports pre-start blockers before any source heartbeat arrives', async () => {
  const h = guardHarness()
  let status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_stopped')
  assert.equal(status.ready, false)
  assert.equal(status.verdict, 'prestart_blocked')
  assert.equal(status.blockers[0].code, 'source_status_missing')

  await h.guard.noteSourceStatus(heartbeatPayload())
  status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_stopped')
  assert.equal(status.ready, true)
  assert.equal(status.verdict, 'prestart_ok')
  assert.equal(status.confirmations.length, 1)
  assert.equal(status.confirmations[0].pass, true)
  assert.equal(status.source.drained, true)
  assert.equal(status.source.sync.synced, true)
  assert.equal(status.source.fresh, true)
})

test('detecting a started target DSH performs two consecutive confirmations', async () => {
  const h = guardHarness()
  await h.guard.noteSourceStatus(heartbeatPayload())
  h.setProcessCount(2)
  const status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_running_ready')
  assert.equal(status.verdict, 'ready')
  assert.equal(status.ready, true)
  assert.equal(status.dshRunning, true)
  assert.equal(status.targetDshProcessCount, 2)
  assert.equal(status.confirmations.length, 2)
  assert.ok(status.confirmations.every(item => item.pass === true))
  assert.ok(h.logs.some(entry => entry.event === 'target.dsh_started'))
  assert.ok(h.logs.some(entry => entry.event === 'target.startup_guard' && entry.message.includes('双重确认通过')))
})

test('a second confirmation failure marks a running target DSH unsafe', async () => {
  let guardRef = null
  const h = guardHarness({
    sleep: async () => {
      await guardRef.noteSourceStatus(heartbeatPayload({
        activity: { drained: false, quietForMs: 0, dshFiles: 2, workspaceFiles: 3, workspaces: 1, ok: true },
      }))
    },
  })
  guardRef = h.guard
  await h.guard.noteSourceStatus(heartbeatPayload())
  h.setProcessCount(1)
  const status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  assert.equal(status.ready, false)
  assert.equal(status.confirmations.length, 2)
  assert.equal(status.confirmations[0].pass, true)
  assert.equal(status.confirmations[1].pass, false)
  assert.ok(status.blockers.some(item => item.code === 'source_not_drained'))
  assert.ok(h.logs.some(entry => entry.event === 'target.startup_guard' && entry.message.includes('未通过')))
})

test('guard rejects stale source heartbeats and mismatched target staging', async () => {
  const stale = guardHarness()
  await stale.guard.noteSourceStatus(heartbeatPayload())
  stale.setNow(1_000_000 + 20_000)
  stale.setProcessCount(1)
  let status = await stale.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  assert.ok(status.blockers.some(item => item.code === 'source_status_stale'))
  assert.equal(status.confirmations.length, 1)

  const mismatch = guardHarness({ readLocalStagingUpdatedAt: async () => 's2' })
  await mismatch.guard.noteSourceStatus(heartbeatPayload())
  mismatch.setProcessCount(1)
  status = await mismatch.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  assert.ok(status.blockers.some(item => item.code === 'target_staging_out_of_sync'))
  assert.equal(status.confirmations.length, 1)
})

test('guard records source-not-drained, sync-incomplete and role blockers', async () => {
  const h = guardHarness()
  await h.guard.noteSourceStatus(heartbeatPayload({
    activity: { drained: false, quietForMs: 100, dshFiles: 2, workspaceFiles: 3, workspaces: 1, ok: true },
    sync: { synced: false, stagingUpdatedAt: 's1', workspaceFilesUpdatedAt: 'w1', completedAt: null },
  }))
  h.setProcessCount(1)
  let status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  assert.ok(status.blockers.some(item => item.code === 'source_not_drained'))
  assert.ok(status.blockers.some(item => item.code === 'source_sync_incomplete'))

  const warning = guardHarness()
  warning.setRole({ state: 'standby', owner: 'source', generation: 3 })
  await warning.guard.noteSourceStatus(heartbeatPayload({
    sourceRole: { state: 'active', owner: 'source', generation: 3 },
  }))
  status = await warning.guard.checkNow()
  assert.equal(status.state, 'dsh_stopped')
  assert.equal(status.ready, false)
  assert.ok(status.blockers.some(item => item.code === 'target_role_not_active'))
  assert.ok(status.blockers.some(item => item.code === 'source_role_not_fenced'))
  warning.setProcessCount(1)
  status = await warning.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  assert.ok(status.blockers.some(item => item.code === 'target_role_not_active'))
  assert.ok(status.blockers.some(item => item.code === 'source_role_not_fenced'))
})

test('guard notices when the target DSH exits after a ready check', async () => {
  const h = guardHarness()
  await h.guard.noteSourceStatus(heartbeatPayload())
  h.setProcessCount(1)
  let status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_running_ready')
  h.setProcessCount(0)
  status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_stopped')
  assert.equal(status.dshRunning, false)
  assert.ok(h.logs.some(entry => entry.event === 'target.dsh_stopped'))
})

test('guard explains disabled or paused auto-sync instead of a generic sync-incomplete blocker', async () => {
  const disabled = guardHarness()
  await disabled.guard.noteSourceStatus(heartbeatPayload({
    activity: { drained: false, quietForMs: 0, dshFiles: 2, workspaceFiles: 3, workspaces: 1, ok: true },
    autoSync: { enabled: false, state: 'disabled', reason: 'auto_sync_disabled', lastSyncAt: null },
    sync: { synced: false, stagingUpdatedAt: null, workspaceFilesUpdatedAt: null, completedAt: null },
  }))
  let status = await disabled.guard.checkNow()
  let codes = status.blockers.map(item => item.code)
  assert.ok(codes.includes('source_auto_sync_disabled'))
  assert.ok(!codes.includes('source_sync_incomplete'))
  assert.match(status.blockers.find(item => item.code === 'source_not_drained').message, /未进行排空检测/)
  assert.match(status.blockers.find(item => item.code === 'source_auto_sync_disabled').message, /源端自动同步已关闭/)

  const paused = guardHarness()
  await paused.guard.noteSourceStatus(heartbeatPayload({
    autoSync: { enabled: true, state: 'paused', reason: 'source_not_active', lastSyncAt: null },
    sync: { synced: false, stagingUpdatedAt: 's1', workspaceFilesUpdatedAt: 'w1', completedAt: null },
  }))
  status = await paused.guard.checkNow()
  codes = status.blockers.map(item => item.code)
  assert.ok(codes.includes('source_auto_sync_paused'))
  assert.ok(!codes.includes('source_not_drained'))
  assert.ok(!codes.includes('source_sync_incomplete'))
  assert.match(status.blockers.find(item => item.code === 'source_auto_sync_paused').message, /不是活动写者/)

  const targetOff = guardHarness()
  await targetOff.guard.noteSourceStatus(heartbeatPayload({
    activity: { drained: false, quietForMs: 0, dshFiles: 2, workspaceFiles: 3, workspaces: 1, ok: true },
    autoSync: { enabled: true, state: 'paused', reason: 'target_auto_sync_disabled', lastSyncAt: null },
    sync: { synced: false, stagingUpdatedAt: 's1', workspaceFilesUpdatedAt: 'w1', completedAt: null },
  }))
  status = await targetOff.guard.checkNow()
  codes = status.blockers.map(item => item.code)
  assert.ok(codes.includes('target_auto_sync_disabled'))
  assert.match(status.blockers.find(item => item.code === 'source_not_drained').message, /目标端自动同步开关已关闭/)
})

test('guard reports an active source turn or background job as not drained', async () => {
  const h = guardHarness()
  await h.guard.noteSourceStatus(heartbeatPayload({
    activity: {
      drained: false,
      busy: true,
      busyReason: 'active-turn',
      activeTurns: 1,
      runningJobs: 0,
      quietForMs: 0,
      dshFiles: 2,
      workspaceFiles: 3,
      workspaces: 1,
      ok: true,
    },
    autoSync: {
      enabled: true,
      state: 'waiting',
      reason: 'dsh_busy',
      lastSyncAt: null,
      lastAttemptAt: null,
      lastError: null,
    },
    sync: {
      synced: false,
      stagingUpdatedAt: 's1',
      workspaceFilesUpdatedAt: 'w1',
      completedAt: null,
    },
  }))
  h.setProcessCount(1)
  const status = await h.guard.checkNow()
  assert.equal(status.state, 'dsh_running_unsafe')
  const drained = status.blockers.find(item => item.code === 'source_not_drained')
  assert.ok(drained)
  assert.match(drained.message, /进行中的回合或未结束的后台任务/)
})
