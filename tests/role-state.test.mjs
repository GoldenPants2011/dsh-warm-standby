import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createInitialRoleState,
  evaluateRolePair,
  evaluateStagingGuard,
  RoleStateError,
  RoleStateStore,
  roleStateSummary,
} from '../src/role-state.js'

const FIXED_TIME = new Date('2026-01-01T00:00:00.000Z')

function state(role, patch = {}) {
  return { ...createInitialRoleState(role, FIXED_TIME), ...patch }
}

test('initializes source active and target standby role states and persists them', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceStore = new RoleStateStore({ stateDir: path.join(root, 'source'), localRole: 'source' })
  const targetStore = new RoleStateStore({ stateDir: path.join(root, 'target'), localRole: 'target' })

  const source = await sourceStore.ensure()
  const target = await targetStore.ensure()
  assert.equal(source.owner, 'source')
  assert.equal(source.generation, 1)
  assert.equal(source.state, 'active')
  assert.equal(target.owner, 'source')
  assert.equal(target.generation, 1)
  assert.equal(target.state, 'standby')

  const persisted = JSON.parse(await readFile(path.join(root, 'source', 'role-state.json'), 'utf8'))
  assert.equal(persisted.localRole, 'source')
  assert.equal(persisted.state, 'active')

  const sourceSummary = roleStateSummary(source)
  const targetSummary = roleStateSummary(target)
  assert.equal(sourceSummary.schema, 'dsh-warm-standby/role-state@1')
  const pair = evaluateRolePair(sourceSummary, targetSummary)
  assert.equal(pair.ok, true)
  assert.equal(evaluateStagingGuard({ sourceRole: sourceSummary, targetRole: targetSummary }).ok, true)
})

test('rejects invalid role transitions and corrupt role files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-invalid-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceStore = new RoleStateStore({ stateDir: path.join(root, 'source'), localRole: 'source' })
  const targetStore = new RoleStateStore({ stateDir: path.join(root, 'target'), localRole: 'target' })
  const source = await sourceStore.ensure()
  const target = await targetStore.ensure()

  await assert.rejects(
    () => sourceStore.write({ ...source, owner: 'target', state: 'active' }),
    error => error instanceof RoleStateError && error.code === 'role_state_invalid',
  )
  await assert.rejects(
    () => targetStore.write({ ...target, owner: 'target', state: 'standby' }),
    error => error instanceof RoleStateError && error.code === 'role_state_invalid',
  )
  await assert.rejects(
    () => targetStore.write({ ...target, state: 'activating', owner: 'source', activationId: null }),
    error => error instanceof RoleStateError && error.code === 'role_state_invalid_activation',
  )
  const validActivation = await targetStore.write({
    ...target,
    state: 'activating',
    owner: 'source',
    activationId: 'activation-1',
  })
  assert.equal(validActivation.state, 'activating')

  await mkdir(path.join(root, 'broken'), { recursive: true })
  await writeFile(path.join(root, 'broken', 'role-state.json'), 'not-json', 'utf8')
  const brokenStore = new RoleStateStore({ stateDir: path.join(root, 'broken'), localRole: 'source' })
  await assert.rejects(
    () => brokenStore.read(),
    error => error instanceof RoleStateError && error.code === 'role_state_invalid',
  )
})

test('refuses to initialize a missing role state when durable state artifacts remain', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-missing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'workspace-files-staging-state.json'), '{"manifest":{}}\n', 'utf8')
  const store = new RoleStateStore({ stateDir, localRole: 'source' })
  await assert.rejects(
    () => store.ensure(),
    error => error instanceof RoleStateError
      && error.code === 'role_state_missing_with_existing_state'
      && error.message.includes('workspace-files-staging-state.json'),
  )
  await assert.rejects(stat(path.join(stateDir, 'role-state.json')), { code: 'ENOENT' })

  const configOnlyDir = path.join(root, 'config-only')
  await mkdir(configOnlyDir, { recursive: true })
  await writeFile(path.join(configOnlyDir, 'link-key.txt'), 'not-a-real-key\n', 'utf8')
  await writeFile(path.join(configOnlyDir, 'start-standalone.ps1'), '# launcher\n', 'utf8')
  const freshStore = new RoleStateStore({ stateDir: configOnlyDir, localRole: 'source' })
  const initialized = await freshStore.ensure()
  assert.equal(initialized.state, 'active')
  assert.equal(initialized.generation, 1)
})

test('role pair and staging guard reject dual writers and mismatched ownership', () => {
  const activeSource = state('source', { owner: 'source', generation: 1, state: 'active' })
  const standbyTarget = state('target', { owner: 'source', generation: 1, state: 'standby' })
  assert.equal(evaluateRolePair(activeSource, standbyTarget).ok, true)

  const fencedSource = state('source', { owner: 'source', generation: 1, state: 'fenced', activationId: 'activation-1' })
  assert.equal(evaluateRolePair(fencedSource, standbyTarget).ok, true)
  assert.equal(evaluateStagingGuard({ sourceRole: fencedSource, targetRole: standbyTarget }).ok, true)

  const activeTarget = state('target', { owner: 'target', generation: 2, state: 'active' })
  const fencedOldSource = state('source', { owner: 'target', generation: 2, state: 'fenced' })
  assert.equal(evaluateRolePair(fencedOldSource, activeTarget).ok, true)
  const activeGuard = evaluateStagingGuard({ sourceRole: fencedOldSource, targetRole: activeTarget })
  assert.equal(activeGuard.ok, false)
  assert.ok(activeGuard.blockers.some(item => item.code === 'role_state_target_not_standby'))

  const dualWriter = evaluateStagingGuard({
    sourceRole: activeSource,
    targetRole: state('target', { owner: 'target', generation: 2, state: 'active' }),
  })
  assert.equal(dualWriter.ok, false)
  assert.ok(dualWriter.blockers.some(item => item.code === 'role_state_target_not_standby'))
  assert.ok(dualWriter.blockers.some(item => item.code === 'role_state_generation_mismatch'))

  const generationMismatch = evaluateStagingGuard({
    sourceRole: activeSource,
    targetRole: state('target', { owner: 'source', generation: 2, state: 'standby' }),
  })
  assert.equal(generationMismatch.ok, false)
  assert.ok(generationMismatch.blockers.some(item => item.code === 'role_state_generation_mismatch'))

  const activating = evaluateRolePair(
    activeSource,
    state('target', { owner: 'source', generation: 1, state: 'activating', activationId: 'activation-1' }),
  )
  assert.equal(activating.ok, false)
  assert.ok(activating.blockers.some(item => item.code === 'role_state_source_not_fenced'))

  const missing = evaluateRolePair(activeSource, null)
  assert.equal(missing.ok, false)
  assert.ok(missing.blockers.some(item => item.code === 'role_state_target_missing'))
})
