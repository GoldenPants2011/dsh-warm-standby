import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createInitialRoleState, evaluateRolePair, RoleStateStore } from '../src/role-state.js'
import { checkSourceRoleStartup } from '../src/role-startup.js'

const NOW = new Date('2026-01-05T00:00:00.000Z')

function fakePeer(role, { offline = false } = {}) {
  return {
    pings: 0,
    async ping({ sourceRole = null } = {}) {
      this.pings += 1
      if (offline) throw Object.assign(new Error('peer offline'), { code: 'link_unreachable' })
      return {
        roleState: role,
        roleCheck: sourceRole ? evaluateRolePair(sourceRole, role) : null,
      }
    },
  }
}

function peerConfig() {
  return { configured: true, peerUrl: 'http://peer.invalid:43170', keyFile: 'unused' }
}

async function stateDirFor(t, name = 'source-state') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, name)
  await mkdir(stateDir, { recursive: true })
  return { root, stateDir }
}

test('bootstrap missing source state only when the peer independently reports the initial target baseline', async t => {
  const { stateDir } = await stateDirFor(t)
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  const target = createInitialRoleState('target', NOW)
  const client = fakePeer(target)
  const result = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => client,
    now: NOW,
  })
  assert.equal(result.blocked, false)
  assert.equal(result.initialized, true)
  assert.equal(result.missingState, true)
  assert.equal(result.online, true)
  assert.equal(result.ok, true)
  assert.equal(result.local.state, 'active')
  assert.equal(result.local.owner, 'source')
  assert.equal(result.local.generation, 1)
  assert.equal(result.target.generation, 1)
  assert.equal((await store.read()).state, 'active')
})

test('missing source state plus durable artifacts is blocked before any role write', async t => {
  const { stateDir } = await stateDirFor(t)
  await writeFile(path.join(stateDir, 'activation-run.json'), '{"state":"completed"}\n', 'utf8')
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  const client = fakePeer(createInitialRoleState('target', NOW))
  const result = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => client,
    now: NOW,
  })
  assert.equal(result.blocked, true)
  assert.equal(result.code, 'role_state_missing_with_existing_state')
  assert.equal(result.initialized, false)
  assert.equal(client.pings, 0)
  await assert.rejects(stat(path.join(stateDir, 'role-state.json')), { code: 'ENOENT' })
})

test('missing source state is blocked when the peer already has a non-initial ownership generation', async t => {
  const { stateDir } = await stateDirFor(t)
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  const target = {
    ...createInitialRoleState('target', NOW),
    state: 'standby',
    owner: 'source',
    generation: 3,
  }
  const result = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => fakePeer(target),
    now: NOW,
  })
  assert.equal(result.blocked, true)
  assert.equal(result.code, 'role_state_missing_peer_baseline_not_initial')
  assert.equal(result.online, true)
  assert.equal(result.target.generation, 3)
  await assert.rejects(stat(path.join(stateDir, 'role-state.json')), { code: 'ENOENT' })
})

test('missing source state is blocked when the configured peer cannot be reached', async t => {
  const { stateDir } = await stateDirFor(t)
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  const result = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => fakePeer(null, { offline: true }),
    now: NOW,
  })
  assert.equal(result.blocked, true)
  assert.equal(result.code, 'role_state_missing_peer_unavailable')
  assert.equal(result.online, false)
  await assert.rejects(stat(path.join(stateDir, 'role-state.json')), { code: 'ENOENT' })
})

test('existing source state is reconciled against the peer without changing either role', async t => {
  const { stateDir } = await stateDirFor(t)
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  const source = await store.ensure()
  const standby = createInitialRoleState('target', NOW)
  const consistent = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => fakePeer(standby),
    now: NOW,
  })
  assert.equal(consistent.blocked, false)
  assert.equal(consistent.online, true)
  assert.equal(consistent.ok, true)
  assert.equal(consistent.local.state, source.state)
  assert.equal(consistent.initialized, false)

  const activeTarget = {
    ...standby,
    state: 'active',
    owner: 'target',
    generation: 2,
    activationId: 'activation-other',
  }
  const conflict = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => fakePeer(activeTarget),
    now: NOW,
  })
  assert.equal(conflict.blocked, false)
  assert.equal(conflict.online, true)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.check.ok, false)
  assert.equal(conflict.local.state, 'active')
  assert.equal(conflict.target.state, 'active')
  assert.equal((await store.read()).state, 'active')

  const offline = await checkSourceRoleStartup({
    roleStore: store,
    peerConfig,
    createClient: async () => fakePeer(null, { offline: true }),
    now: NOW,
  })
  assert.equal(offline.blocked, false)
  assert.equal(offline.online, false)
  assert.equal(offline.ok, null)
  assert.equal(offline.local.state, 'active')
  assert.equal(offline.error.code, 'link_unreachable')
})
