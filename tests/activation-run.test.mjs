import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createActivationConfirmation } from '../src/activation-confirmation.js'
import {
  ActivationRunError,
  ACTIVATION_RUN_SCHEMA,
  ACTIVATION_RUN_LOCK_FILE,
  readActivationRun,
  releaseFailedSourceFence,
  runSourceActivation,
} from '../src/activation-run.js'
import { RoleStateStore } from '../src/role-state.js'

const CONFIRM_NOW = new Date('2026-01-02T03:00:00.000Z')
const RUN_NOW = new Date('2026-01-02T03:05:00.000Z')
const fixedClock = () => RUN_NOW
const stoppedProbe = async () => ({ dshProcessCount: 0, platform: 'win32' })

async function setup(t, { confirmation = true, now = CONFIRM_NOW, ttlMs = 15 * 60 * 1000, fenced = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'source-state')
  await mkdir(stateDir, { recursive: true })
  const roleStore = new RoleStateStore({ stateDir, localRole: 'source' })
  let role = await roleStore.ensure()
  let created = null
  if (confirmation) {
    created = await createActivationConfirmation({
      stateDir,
      generation: role.generation,
      sourceRole: role,
      targetRole: { state: 'standby', owner: 'source', generation: role.generation },
      now,
      ttlMs,
    })
  }
  if (fenced) {
    role = await roleStore.write({
      ...role,
      state: 'fenced',
      activationId: created.id,
      updatedAt: now.toISOString(),
    })
  }
  return { root, stateDir, roleStore, role, confirmation: created }
}

function createClient({
  targetRole = { schema: 'dsh-warm-standby/role-state@1', localRole: 'target', state: 'standby', owner: 'source', generation: 1, activationId: null, updatedAt: CONFIRM_NOW.toISOString() },
  ping,
  workspace,
  dsh,
  claim,
} = {}) {
  const calls = []
  let currentTarget = { ...targetRole }
  return {
    calls,
    async ping(payload) {
      calls.push({ method: 'ping', payload })
      if (ping) return ping(payload)
      return { ok: true, roleState: currentTarget, roleCheck: { ok: true, blockers: [] } }
    },
    async activationApplyWorkspaceFiles(payload) {
      calls.push({ method: 'activationApplyWorkspaceFiles', payload })
      if (workspace) return workspace(payload)
      return {
        ok: true,
        result: { addedFiles: 1, overwrittenFiles: 2, unchangedFiles: 3, bytesWritten: 2048, backupName: 'backup-1' },
      }
    },
    async activationApplyDshData(payload) {
      calls.push({ method: 'activationApplyDshData', payload })
      if (dsh) return dsh(payload)
      return {
        ok: true,
        result: { runId: 'run-1', sessions: 4, sessionsSkipped: 1, workspaces: 2, backupName: 'backup-1' },
      }
    },
    async activationClaim(payload) {
      calls.push({ method: 'activationClaim', payload })
      if (claim) return claim(payload)
      currentTarget = {
        ...currentTarget,
        state: 'active',
        owner: 'target',
        generation: payload.generation + 1,
        activationId: payload.activationId,
      }
      return { ok: true, roleState: currentTarget }
    },
  }
}

function runArgs(fixture, client, overrides = {}) {
  return {
    stateDir: fixture.stateDir,
    roleStore: fixture.roleStore,
    client,
    confirm: true,
    probeSource: stoppedProbe,
    now: RUN_NOW,
    clock: fixedClock,
    ...overrides,
  }
}

test('activation runner fences source, applies target artifacts in order and flips ownership', async t => {
  const fixture = await setup(t)
  const client = createClient()
  const run = await runSourceActivation(runArgs(fixture, client))

  assert.equal(run.schema, ACTIVATION_RUN_SCHEMA)
  assert.equal(run.ok, true)
  assert.equal(run.state, 'completed')
  assert.equal(run.mode, 'ownership-flip')
  assert.equal(run.ownershipFlipped, true)
  assert.equal(run.activationId, fixture.confirmation.id)
  assert.equal(run.steps.length, 7)
  assert.ok(run.steps.every(step => step.state === 'done'))
  assert.deepEqual(client.calls.map(call => call.method), [
    'ping',
    'activationApplyWorkspaceFiles',
    'activationApplyDshData',
    'activationClaim',
  ])
  for (const call of client.calls.slice(1, 3)) {
    assert.equal(call.payload.activationId, fixture.confirmation.id)
    assert.equal(call.payload.generation, 1)
    assert.equal(call.payload.sourceRole.state, 'fenced')
    assert.equal(call.payload.sourceRole.owner, 'source')
    assert.equal(call.payload.sourceRole.activationId, fixture.confirmation.id)
  }
  assert.deepEqual(client.calls[3].payload, { activationId: fixture.confirmation.id, generation: 1 })
  const finalRole = await fixture.roleStore.read()
  assert.equal(finalRole.state, 'fenced')
  assert.equal(finalRole.owner, 'target')
  assert.equal(finalRole.generation, 2)
  assert.equal(finalRole.activationId, fixture.confirmation.id)
  assert.equal(run.sourceRoleAfter.owner, 'target')
  assert.equal(run.targetRole.state, 'active')
  assert.equal(run.targetRole.owner, 'target')
  assert.equal(run.targetRole.generation, 2)
  const record = await readActivationRun(fixture.stateDir)
  assert.equal(record.runId, run.runId)
  assert.equal(record.ok, true)
  await assert.rejects(stat(path.join(fixture.stateDir, ACTIVATION_RUN_LOCK_FILE)), { code: 'ENOENT' })
})

test('activation runner write-only fences and applies target data without claiming ownership', async t => {
  const fixture = await setup(t)
  const client = createClient()
  const run = await runSourceActivation(runArgs(fixture, client, { writeOnly: true }))

  assert.equal(run.ok, true)
  assert.equal(run.state, 'completed')
  assert.equal(run.mode, 'write-only')
  assert.equal(run.ownershipFlipped, false)
  assert.equal(run.steps.length, 6)
  assert.deepEqual(run.steps.map(step => step.key), [
    'validate',
    'target-check',
    'source-probe',
    'fence',
    'workspace-files',
    'dsh-data',
  ])
  assert.ok(run.steps.every(step => step.state === 'done'))
  assert.deepEqual(client.calls.map(call => call.method), [
    'ping',
    'activationApplyWorkspaceFiles',
    'activationApplyDshData',
  ])
  const finalRole = await fixture.roleStore.read()
  assert.equal(finalRole.state, 'fenced')
  assert.equal(finalRole.owner, 'source')
  assert.equal(finalRole.generation, 1)
  assert.equal(finalRole.activationId, fixture.confirmation.id)
  assert.equal(run.sourceRoleAfter.state, 'fenced')
  assert.equal(run.sourceRoleAfter.owner, 'source')
  assert.equal(run.targetRole.state, 'standby')
  assert.equal(run.targetRole.owner, 'source')
  const record = await readActivationRun(fixture.stateDir)
  assert.equal(record.runId, run.runId)
  assert.equal(record.mode, 'write-only')
  assert.equal(record.ownershipFlipped, false)
  await assert.rejects(stat(path.join(fixture.stateDir, ACTIVATION_RUN_LOCK_FILE)), { code: 'ENOENT' })
})

test('activation runner refuses while source DSH is running before fencing or target writes', async t => {
  const fixture = await setup(t)
  const client = createClient()
  let stopCalls = 0
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client, {
      probeSource: async () => ({ dshProcessCount: 2, platform: 'win32' }),
      sourceStop: async () => {
        stopCalls += 1
        return { priorProcessCount: 2, stoppedProcessCount: 2, remainingProcessCount: 0 }
      },
    })),
    error => {
      assert.ok(error instanceof ActivationRunError)
      assert.equal(error.code, 'activation_source_dsh_running')
      assert.equal(error.step, 'source-probe')
      assert.equal(error.run.ok, false)
      assert.equal(error.run.steps.find(step => step.key === 'source-probe').state, 'failed')
      return true
    },
  )
  assert.equal(stopCalls, 0)
  assert.deepEqual(client.calls.map(call => call.method), ['ping'])
  const role = await fixture.roleStore.read()
  assert.equal(role.state, 'active')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 1)
  const record = await readActivationRun(fixture.stateDir)
  assert.equal(record.state, 'failed')
  assert.equal(record.error.code, 'activation_source_dsh_running')
})

test('activation runner with stopSource stops source DSH after the target check and then completes', async t => {
  const fixture = await setup(t)
  const client = createClient()
  let processCount = 4
  let stopCalls = 0
  const run = await runSourceActivation(runArgs(fixture, client, {
    stopSource: true,
    probeSource: async () => ({ dshProcessCount: processCount, platform: 'win32' }),
    sourceStop: async ({ timeoutMs }) => {
      stopCalls += 1
      assert.equal(timeoutMs, 60000)
      const prior = processCount
      processCount = 0
      return { priorProcessCount: prior, stoppedProcessCount: prior, remainingProcessCount: 0 }
    },
  }))
  assert.equal(stopCalls, 1)
  assert.equal(run.ok, true)
  assert.equal(run.steps.length, 8)
  assert.ok(run.steps.every(step => step.state === 'done'))
  const stopStep = run.steps.find(step => step.key === 'source-stop')
  assert.equal(stopStep.result.alreadyStopped, false)
  assert.equal(stopStep.result.priorProcessCount, 4)
  assert.equal(stopStep.result.remainingProcessCount, 0)
  assert.equal(run.sourceRoleAfter.owner, 'target')
  assert.equal(run.sourceRoleAfter.generation, 2)
  assert.deepEqual(client.calls.map(call => call.method), [
    'ping',
    'activationApplyWorkspaceFiles',
    'activationApplyDshData',
    'activationClaim',
  ])
  const keys = run.steps.map(step => step.key)
  assert.ok(keys.indexOf('target-check') < keys.indexOf('source-stop'))
  assert.ok(keys.indexOf('source-stop') < keys.indexOf('source-probe'))
  assert.ok(keys.indexOf('source-probe') < keys.indexOf('fence'))
})

test('activation runner aborts before fencing when stopSource cannot stop all DSH processes', async t => {
  const fixture = await setup(t)
  const client = createClient()
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client, {
      stopSource: true,
      probeSource: async () => ({ dshProcessCount: 3, platform: 'win32' }),
      sourceStop: async () => ({ priorProcessCount: 3, stoppedProcessCount: 0, remainingProcessCount: 1 }),
    })),
    error => {
      assert.ok(error instanceof ActivationRunError)
      assert.equal(error.code, 'activation_source_stop_failed')
      assert.equal(error.step, 'source-stop')
      assert.equal(error.run.ok, false)
      assert.equal(error.run.steps.find(step => step.key === 'source-stop').state, 'failed')
      assert.equal(error.run.steps.find(step => step.key === 'source-probe').state, 'pending')
      return true
    },
  )
  assert.deepEqual(client.calls.map(call => call.method), ['ping'])
  const role = await fixture.roleStore.read()
  assert.equal(role.state, 'active')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 1)
})

test('activation runner checks source quiet window before stopping source DSH', async t => {
  const fixture = await setup(t)
  const client = createClient()
  let processCount = 2
  let idleChecks = 0
  let drainOptions = null
  const run = await runSourceActivation(runArgs(fixture, client, {
    stopSource: true,
    drainSource: true,
    drainMs: 25,
    drainTimeoutMs: 1000,
    drainPollMs: 10,
    dshHome: 'X:\\temp-dsh',
    probeSource: async () => ({ dshProcessCount: processCount, platform: 'win32' }),
    checkIdle: async options => {
      idleChecks += 1
      drainOptions = options
      return { idle: true, skipped: false, quietMs: 25, fileCount: 7, observedChanges: 0, polls: 2 }
    },
    sourceStop: async () => {
      const prior = processCount
      processCount = 0
      return { priorProcessCount: prior, stoppedProcessCount: prior, remainingProcessCount: 0 }
    },
  }))
  assert.equal(idleChecks, 1)
  assert.deepEqual(drainOptions, { dshHome: 'X:\\temp-dsh', quietMs: 25, timeoutMs: 1000, pollMs: 10 })
  assert.equal(run.ok, true)
  assert.equal(run.steps.length, 9)
  const keys = run.steps.map(step => step.key)
  assert.ok(keys.indexOf('target-check') < keys.indexOf('source-drain'))
  assert.ok(keys.indexOf('source-drain') < keys.indexOf('source-stop'))
  assert.ok(keys.indexOf('source-stop') < keys.indexOf('source-probe'))
  const drainStep = run.steps.find(step => step.key === 'source-drain')
  assert.equal(drainStep.result.idle, true)
  assert.equal(drainStep.result.fileCount, 7)
})

test('activation runner aborts before stopping when source DSH data is not quiet', async t => {
  const fixture = await setup(t)
  const client = createClient()
  let stopCalls = 0
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client, {
      stopSource: true,
      drainSource: true,
      drainMs: 50,
      dshHome: 'X:\\temp-dsh',
      probeSource: async () => ({ dshProcessCount: 2, platform: 'win32' }),
      checkIdle: async () => ({ idle: false, skipped: false, quietMs: 50, fileCount: 1, observedChanges: 2, polls: 10 }),
      sourceStop: async () => {
        stopCalls += 1
        return { priorProcessCount: 2, stoppedProcessCount: 2, remainingProcessCount: 0 }
      },
    })),
    error => {
      assert.ok(error instanceof ActivationRunError)
      assert.equal(error.code, 'activation_source_not_idle')
      assert.equal(error.step, 'source-drain')
      assert.equal(error.run.ok, false)
      assert.equal(error.run.steps.find(step => step.key === 'source-drain').state, 'failed')
      assert.equal(error.run.steps.find(step => step.key === 'source-stop').state, 'pending')
      return true
    },
  )
  assert.equal(stopCalls, 0)
  assert.deepEqual(client.calls.map(call => call.method), ['ping'])
  const role = await fixture.roleStore.read()
  assert.equal(role.state, 'active')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 1)
})

test('activation runner requires an unexpired activation confirmation and explicit confirm', async t => {
  const missingFixture = await setup(t, { confirmation: false })
  const missingClient = createClient()
  await assert.rejects(
    () => runSourceActivation(runArgs(missingFixture, missingClient)),
    error => error instanceof ActivationRunError && error.code === 'activation_confirmation_missing',
  )
  assert.equal(missingClient.calls.length, 0)
  assert.equal((await missingFixture.roleStore.read()).state, 'active')

  const expiredFixture = await setup(t)
  const expiredClient = createClient()
  await assert.rejects(
    () => runSourceActivation(runArgs(expiredFixture, expiredClient, {
      now: new Date('2026-01-02T03:20:00.000Z'),
    })),
    error => error instanceof ActivationRunError
      && error.code === 'activation_confirmation_expired'
      && error.step === 'validate',
  )
  assert.equal(expiredClient.calls.length, 0)
  assert.equal((await expiredFixture.roleStore.read()).state, 'active')

  const confirmFixture = await setup(t)
  await assert.rejects(
    () => runSourceActivation(runArgs(confirmFixture, createClient(), { confirm: false })),
    error => error instanceof ActivationRunError && error.code === 'activation_run_confirmation_required',
  )
  assert.equal(await readActivationRun(confirmFixture.stateDir), null)
})

test('activation runner leaves the source fenced when target workspace apply fails and does not continue', async t => {
  const fixture = await setup(t)
  const client = createClient({
    workspace: async () => {
      throw Object.assign(new Error('工作区落盘计划存在阻断项'), { code: 'workspace_files_apply_plan_blocked' })
    },
  })
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client)),
    error => {
      assert.ok(error instanceof ActivationRunError)
      assert.equal(error.code, 'workspace_files_apply_plan_blocked')
      assert.equal(error.step, 'workspace-files')
      assert.equal(error.run.ok, false)
      assert.equal(error.run.steps.find(step => step.key === 'workspace-files').state, 'failed')
      assert.equal(error.run.steps.find(step => step.key === 'dsh-data').state, 'pending')
      return true
    },
  )
  assert.equal(client.calls.some(call => call.method === 'activationApplyDshData'), false)
  assert.equal(client.calls.some(call => call.method === 'activationClaim'), false)
  const role = await fixture.roleStore.read()
  assert.equal(role.state, 'fenced')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 1)
  assert.equal(role.activationId, fixture.confirmation.id)
})

test('activation runner restores the source fenced state when target claim fails', async t => {
  const fixture = await setup(t)
  const client = createClient({
    claim: async () => {
      throw Object.assign(new Error('目标端仍有 1 个 DSH 进程'), { code: 'role_flip_target_dsh_running' })
    },
  })
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client)),
    error => {
      assert.ok(error instanceof ActivationRunError)
      assert.equal(error.code, 'role_flip_target_claim_failed')
      assert.equal(error.step, 'ownership')
      assert.equal(error.run.ok, false)
      assert.equal(error.run.steps.find(step => step.key === 'ownership').state, 'failed')
      return true
    },
  )
  const role = await fixture.roleStore.read()
  assert.equal(role.state, 'fenced')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 1)
  assert.equal(role.activationId, fixture.confirmation.id)
  assert.equal((await readActivationRun(fixture.stateDir)).error.code, 'role_flip_target_claim_failed')
})

test('activation runner resumes from an existing source fence with the same confirmation', async t => {
  const fixture = await setup(t, { fenced: true })
  const client = createClient()
  const run = await runSourceActivation(runArgs(fixture, client))
  assert.equal(run.ok, true)
  assert.equal((await fixture.roleStore.read()).owner, 'target')
  assert.equal((await fixture.roleStore.read()).generation, 2)
  assert.equal(run.sourceRoleBefore.state, 'fenced')
})

test('activation runner refuses a concurrent run and keeps the existing run record', async t => {
  const fixture = await setup(t)
  const existing = {
    schema: ACTIVATION_RUN_SCHEMA,
    runId: 'existing-run',
    state: 'running',
    steps: [],
  }
  await writeFile(path.join(fixture.stateDir, 'activation-run.json'), JSON.stringify(existing), 'utf8')
  await writeFile(path.join(fixture.stateDir, ACTIVATION_RUN_LOCK_FILE), JSON.stringify({ pid: 1 }), 'utf8')
  const client = createClient()
  await assert.rejects(
    () => runSourceActivation(runArgs(fixture, client)),
    error => error instanceof ActivationRunError && error.code === 'activation_run_in_progress',
  )
  assert.equal(client.calls.length, 0)
  assert.deepEqual(await readActivationRun(fixture.stateDir), existing)
  assert.equal((await fixture.roleStore.read()).state, 'active')
})

async function writeFailedPlanRun(stateDir, activationId, { failedKey = 'workspace-files', failedCode = 'workspace_files_apply_plan_blocked' } = {}) {
  await writeFile(path.join(stateDir, 'activation-run.json'), JSON.stringify({
    schema: ACTIVATION_RUN_SCHEMA,
    runId: 'failed-plan-run',
    mode: 'write-only',
    state: 'failed',
    activationId,
    error: { code: failedCode, message: '目标工作区文件写入计划被阻断', step: failedKey },
    steps: [
      { key: 'fence', label: '源端进入写栅栏', state: 'done' },
      { key: failedKey, label: '目标端写入工作区文件', state: 'failed', error: { code: failedCode, message: '目标工作区文件写入计划被阻断', step: failedKey } },
    ],
  }, null, 2), 'utf8')
}

test('a failed source fence can be released only before any target write while target is same-generation standby', async t => {
  const fixture = await setup(t, { fenced: true })
  await writeFailedPlanRun(fixture.stateDir, fixture.confirmation.id)
  const client = createClient()
  const result = await releaseFailedSourceFence({
    stateDir: fixture.stateDir,
    roleStore: fixture.roleStore,
    client,
    confirm: true,
    now: RUN_NOW,
  })
  assert.equal(result.roleState.state, 'active')
  assert.equal(result.roleState.owner, 'source')
  assert.equal(result.roleState.generation, 1)
  const stored = await fixture.roleStore.read()
  assert.equal(stored.state, 'active')
  assert.equal(stored.activationId, null)
  assert.equal(stored.generation, 1)
  const run = await readActivationRun(fixture.stateDir)
  assert.equal(run.state, 'failed')
  assert.equal(run.fenceReleasedActivationId, fixture.confirmation.id)
})

test('fence release refuses later-step failures and a target that is not standby', async t => {
  const laterFailure = await setup(t, { fenced: true })
  await writeFailedPlanRun(laterFailure.stateDir, laterFailure.confirmation.id, { failedKey: 'dsh-data', failedCode: 'activation_apply_failed' })
  await assert.rejects(
    () => releaseFailedSourceFence({ stateDir: laterFailure.stateDir, roleStore: laterFailure.roleStore, client: createClient(), confirm: true }),
    error => error instanceof ActivationRunError && error.code === 'activation_release_not_safe',
  )
  assert.equal((await laterFailure.roleStore.read()).state, 'fenced')

  const targetActive = await setup(t, { fenced: true })
  await writeFailedPlanRun(targetActive.stateDir, targetActive.confirmation.id)
  const activeTargetClient = createClient({
    targetRole: { schema: 'dsh-warm-standby/role-state@1', localRole: 'target', state: 'active', owner: 'target', generation: 1, activationId: null, updatedAt: CONFIRM_NOW.toISOString() },
  })
  await assert.rejects(
    () => releaseFailedSourceFence({ stateDir: targetActive.stateDir, roleStore: targetActive.roleStore, client: activeTargetClient, confirm: true }),
    error => error instanceof ActivationRunError && error.code === 'activation_release_target_not_standby',
  )
  assert.equal((await targetActive.roleStore.read()).state, 'fenced')
})
