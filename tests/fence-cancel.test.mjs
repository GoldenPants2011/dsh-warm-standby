import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createActivationConfirmation, readActivationConfirmation } from '../src/activation-confirmation.js'
import { cancelSourceFence } from '../src/activation-run.js'
import { LinkClient } from '../src/link-client.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { RoleStateStore } from '../src/role-state.js'
import { createStandbyServer } from '../src/server.js'

async function createCancelFixture(t, { probeCount = 0, targetActive = false, apply = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-fence-cancel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceState = path.join(root, 'source-state')
  const targetState = path.join(root, 'target-state')
  await mkdir(sourceState, { recursive: true })
  await mkdir(targetState, { recursive: true })
  const sourceStore = new RoleStateStore({ stateDir: sourceState, localRole: 'source' })
  await sourceStore.write({
    state: 'fenced',
    owner: 'source',
    generation: 1,
    activationId: 'activation-cancel-1',
    updatedAt: new Date().toISOString(),
  })
  const targetStore = new RoleStateStore({ stateDir: targetState, localRole: 'target' })
  await targetStore.write(targetActive
    ? {
        state: 'active',
        owner: 'target',
        generation: 1,
        activationId: 'activation-cancel-1',
        updatedAt: new Date().toISOString(),
      }
    : {
        state: 'standby',
        owner: 'source',
        generation: 1,
        activationId: null,
        updatedAt: new Date().toISOString(),
      })
  if (apply) {
    await writeFile(
      path.join(targetState, 'activation-apply-run.json'),
      JSON.stringify({ schema: 'dsh-warm-standby/activation-apply-run@1' }),
      'utf8',
    )
  }
  await createActivationConfirmation({
    stateDir: sourceState,
    generation: 1,
    sourceRole: { state: 'fenced', owner: 'source', generation: 1 },
    targetRole: { state: 'standby', owner: 'source', generation: 1 },
  })
  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8')
  const server = createReceiverServer({
    stateDir: targetState,
    linkKey,
    systemProbe: async () => ({ dshProcessCount: probeCount }),
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const client = new LinkClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: linkKey })
  const readSourceRole = async () => JSON.parse(await readFile(path.join(sourceState, 'role-state.json'), 'utf8'))
  const readTargetRole = async () => JSON.parse(await readFile(path.join(targetState, 'role-state.json'), 'utf8'))
  return {
    root,
    sourceState,
    targetState,
    sourceStore,
    targetStore,
    client,
    keyFile,
    receiverPort: server.address().port,
    readSourceRole,
    readTargetRole,
  }
}

test('cancelling a write fence restores the active source, keeps target unchanged and clears the confirmation', async t => {
  const fixture = await createCancelFixture(t)
  const targetBefore = await fixture.readTargetRole()
  const result = await cancelSourceFence({
    stateDir: fixture.sourceState,
    roleStore: fixture.sourceStore,
    client: fixture.client,
    confirm: true,
  })
  assert.equal(result.roleState.state, 'active')
  assert.equal(result.roleState.owner, 'source')
  assert.equal(result.roleState.generation, 1)
  assert.equal(result.roleState.activationId, null)
  assert.equal(result.previousActivationId, 'activation-cancel-1')
  assert.equal(result.targetRole.state, 'standby')
  assert.equal(result.targetRole.owner, 'source')
  assert.equal(result.targetRole.generation, 1)
  assert.equal(result.targetDshProcessCount, 0)
  assert.equal(result.confirmationCleared, true)
  const sourceAfter = await fixture.readSourceRole()
  assert.equal(sourceAfter.state, 'active')
  assert.equal(sourceAfter.owner, 'source')
  assert.equal(sourceAfter.activationId, null)
  assert.deepEqual(await fixture.readTargetRole(), targetBefore)
  assert.equal(await readActivationConfirmation(fixture.sourceState), null)
})

test('cancelling a write fence requires confirmation and a fenced source', async t => {
  const fixture = await createCancelFixture(t)
  await assert.rejects(
    () => cancelSourceFence({
      stateDir: fixture.sourceState,
      roleStore: fixture.sourceStore,
      client: fixture.client,
    }),
    error => error.code === 'activation_fence_cancel_confirmation_required',
  )
  await cancelSourceFence({
    stateDir: fixture.sourceState,
    roleStore: fixture.sourceStore,
    client: fixture.client,
    confirm: true,
  })
  await assert.rejects(
    () => cancelSourceFence({
      stateDir: fixture.sourceState,
      roleStore: fixture.sourceStore,
      client: fixture.client,
      confirm: true,
    }),
    error => error.code === 'activation_fence_cancel_not_fenced',
  )
})

test('cancelling a write fence is refused after target activation writes', async t => {
  const fixture = await createCancelFixture(t, { apply: true })
  await assert.rejects(
    () => cancelSourceFence({
      stateDir: fixture.sourceState,
      roleStore: fixture.sourceStore,
      client: fixture.client,
      confirm: true,
    }),
    error => {
      assert.equal(error.code, 'activation_fence_cancel_target_applied')
      assert.match(error.message, /已有工作区文件或目标 DSH 数据写入记录/)
      return true
    },
  )
  assert.equal((await fixture.readSourceRole()).state, 'fenced')
  assert.ok(await readActivationConfirmation(fixture.sourceState))
})

test('cancelling a write fence is refused while target DSH is running or target is not standby', async t => {
  const running = await createCancelFixture(t, { probeCount: 2 })
  await assert.rejects(
    () => cancelSourceFence({
      stateDir: running.sourceState,
      roleStore: running.sourceStore,
      client: running.client,
      confirm: true,
    }),
    error => {
      assert.equal(error.code, 'activation_fence_cancel_target_dsh_running')
      assert.match(error.message, /目标端仍有 2 个 DSH 进程/)
      return true
    },
  )
  assert.equal((await running.readSourceRole()).state, 'fenced')

  const active = await createCancelFixture(t, { targetActive: true })
  await assert.rejects(
    () => cancelSourceFence({
      stateDir: active.sourceState,
      roleStore: active.sourceStore,
      client: active.client,
      confirm: true,
    }),
    error => error.code === 'activation_fence_cancel_target_not_standby' || error.code === 'activation_fence_cancel_target_dsh_running',
  )
  assert.equal((await active.readSourceRole()).state, 'fenced')
})

test('source HTTP fence cancel route restores the active source through the encrypted target check', async t => {
  const fixture = await createCancelFixture(t)
  const server = createStandbyServer({
    stateDir: fixture.sourceState,
    peerUrl: `http://127.0.0.1:${fixture.receiverPort}`,
    linkKeyFile: fixture.keyFile,
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const noConfirm = await fetch(`${baseUrl}/api/activation/cancel-fence`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(noConfirm.status, 400)
  const response = await fetch(`${baseUrl}/api/activation/cancel-fence`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.roleState.state, 'active')
  assert.equal(body.roleState.owner, 'source')
  assert.equal(body.roleState.generation, 1)
  assert.equal(body.roleState.activationId, null)
  assert.equal(body.targetRole.state, 'standby')
  const stored = await fixture.readSourceRole()
  assert.equal(stored.state, 'active')
  assert.equal(stored.activationId, null)
  assert.equal(await readActivationConfirmation(fixture.sourceState), null)
  const progress = await (await fetch(`${baseUrl}/api/progress`)).json()
  const operation = progress.operations.find(item => item.key === 'activation-cancel-fence')
  assert.equal(operation.state, 'completed')
  assert.equal(operation.message, '源端已恢复活动写者')
  assert.equal(operation.result.generation, 1)
})
