import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { evaluateRolePair, RoleStateStore } from '../src/role-state.js'
import {
  demoteTargetOwnership,
  failbackSourceOwnership,
  RoleFailbackError,
} from '../src/role-failback.js'

const ACTIVATION_ID = 'activation-failback-1'
const NOW = new Date('2026-01-04T00:00:00.000Z')

async function createFixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-failback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = path.join(root, 'source-state')
  const targetDir = path.join(root, 'target-state')
  await mkdir(sourceDir, { recursive: true })
  await mkdir(targetDir, { recursive: true })
  const source = new RoleStateStore({ stateDir: sourceDir, localRole: 'source' })
  const target = new RoleStateStore({ stateDir: targetDir, localRole: 'target' })
  await source.ensure()
  await target.ensure()
  await source.write({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    state: 'fenced',
    owner: 'target',
    generation: 2,
    activationId: ACTIVATION_ID,
    updatedAt: NOW.toISOString(),
  })
  await target.write({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'target',
    state: 'active',
    owner: 'target',
    generation: 2,
    activationId: ACTIVATION_ID,
    updatedAt: NOW.toISOString(),
  })
  await writeFile(path.join(targetDir, 'activation-backup.json'), '{"backup":true}')
  await writeFile(path.join(targetDir, 'workspace-files-apply-run.json'), '{"workspace":true}')
  await writeFile(path.join(targetDir, 'activation-apply-run.json'), '{"activation":true}')
  await writeFile(path.join(targetDir, 'unrelated.txt'), 'keep')
  const sourceSummary = {
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    state: 'fenced',
    owner: 'source',
    generation: 3,
    activationId: ACTIVATION_ID,
    updatedAt: NOW.toISOString(),
  }
  return { root, sourceDir, targetDir, source, target, sourceSummary, options }
}

test('failback source enters intermediate state, demotes target and returns source active at generation+1', async t => {
  const fixture = await createFixture(t)
  let demotePayload = null
  const targetRoleAfter = {
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'target',
    state: 'standby',
    owner: 'source',
    generation: 3,
    activationId: null,
    updatedAt: NOW.toISOString(),
  }
  const finalSource = await failbackSourceOwnership({
    roleStore: fixture.source,
    activationId: ACTIVATION_ID,
    demote: async payload => {
      demotePayload = payload
      const fromDisk = await fixture.source.read()
      assert.equal(fromDisk.state, 'fenced')
      assert.equal(fromDisk.owner, 'source')
      assert.equal(fromDisk.generation, 3)
      assert.equal(fromDisk.activationId, ACTIVATION_ID)
    },
    now: NOW,
  })
  assert.equal(demotePayload.activationId, ACTIVATION_ID)
  assert.equal(demotePayload.generation, 2)
  assert.equal(demotePayload.sourceRole.state, 'fenced')
  assert.equal(demotePayload.sourceRole.owner, 'source')
  assert.equal(demotePayload.sourceRole.generation, 3)
  assert.equal(finalSource.state, 'active')
  assert.equal(finalSource.owner, 'source')
  assert.equal(finalSource.generation, 3)
  assert.equal(finalSource.activationId, null)
  assert.equal(evaluateRolePair(finalSource, targetRoleAfter).ok, true)
})

test('failback source restores fenced/owner=target if target demote fails', async t => {
  const fixture = await createFixture(t)
  await assert.rejects(
    () => failbackSourceOwnership({
      roleStore: fixture.source,
      activationId: ACTIVATION_ID,
      demote: async () => {
        throw new Error('target refused')
      },
      now: NOW,
    }),
    error => error instanceof RoleFailbackError
      && error.code === 'role_failback_target_demote_failed'
      && /target refused/.test(error.message),
  )
  const role = await fixture.source.read()
  assert.equal(role.state, 'fenced')
  assert.equal(role.owner, 'target')
  assert.equal(role.generation, 2)
  assert.equal(role.activationId, ACTIVATION_ID)
})

test('target failback demotes active target, archives old activation artifacts and rejects while DSH runs', async t => {
  const fixture = await createFixture(t)
  await assert.rejects(
    () => demoteTargetOwnership({
      stateDir: fixture.targetDir,
      roleStore: fixture.target,
      sourceRole: fixture.sourceSummary,
      activationId: ACTIVATION_ID,
      generation: 2,
      probe: async () => ({ dshProcessCount: 1 }),
      now: NOW,
    }),
    error => error instanceof RoleFailbackError && error.code === 'role_failback_target_dsh_running',
  )
  assert.equal((await fixture.target.read()).state, 'active')
  assert.equal((await stat(path.join(fixture.targetDir, 'activation-backup.json'))).isFile(), true)

  const demoted = await demoteTargetOwnership({
    stateDir: fixture.targetDir,
    roleStore: fixture.target,
    sourceRole: fixture.sourceSummary,
    activationId: ACTIVATION_ID,
    generation: 2,
    probe: async () => ({ dshProcessCount: 0 }),
    now: NOW,
  })
  assert.equal(demoted.roleState.state, 'standby')
  assert.equal(demoted.roleState.owner, 'source')
  assert.equal(demoted.roleState.generation, 3)
  assert.equal(demoted.roleState.activationId, null)
  assert.deepEqual(demoted.archivedFiles.sort(), [
    'activation-apply-run.json',
    'activation-backup.json',
    'workspace-files-apply-run.json',
  ])
  assert.ok(demoted.archiveName)
  for (const name of ['activation-backup.json', 'workspace-files-apply-run.json', 'activation-apply-run.json']) {
    await assert.rejects(stat(path.join(fixture.targetDir, name)), { code: 'ENOENT' })
  }
  const archivedDir = path.join(fixture.targetDir, 'role-failback', demoted.archiveName)
  assert.equal(await readFile(path.join(archivedDir, 'activation-backup.json'), 'utf8'), '{"backup":true}')
  assert.equal(await readFile(path.join(fixture.targetDir, 'unrelated.txt'), 'utf8'), 'keep')
  const role = await fixture.target.read()
  assert.equal(role.state, 'standby')
  assert.equal(role.owner, 'source')
  assert.equal(role.generation, 3)
})

test('target failback refuses invalid activation, generation or source intermediate state', async t => {
  const fixture = await createFixture(t)
  const base = {
    stateDir: fixture.targetDir,
    roleStore: fixture.target,
    sourceRole: fixture.sourceSummary,
    activationId: ACTIVATION_ID,
    generation: 2,
    probe: async () => ({ dshProcessCount: 0 }),
    now: NOW,
  }
  await assert.rejects(
    () => demoteTargetOwnership({ ...base, activationId: 'other' }),
    error => error instanceof RoleFailbackError && error.code === 'role_failback_activation_mismatch',
  )
  await assert.rejects(
    () => demoteTargetOwnership({ ...base, generation: 1 }),
    error => error instanceof RoleFailbackError && error.code === 'role_failback_generation_mismatch',
  )
  await assert.rejects(
    () => demoteTargetOwnership({
      ...base,
      sourceRole: { ...fixture.sourceSummary, owner: 'target' },
    }),
    error => error instanceof RoleFailbackError && error.code === 'role_failback_source_not_fenced',
  )
  assert.equal((await fixture.target.read()).state, 'active')
  assert.equal((await stat(path.join(fixture.targetDir, 'activation-backup.json'))).isFile(), true)
})
