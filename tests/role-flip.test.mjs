import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { evaluateRolePair, RoleStateStore } from '../src/role-state.js'
import {
  claimTargetOwnership,
  completeSourceOwnership,
  fenceSourceOwnership,
  RoleFlipError,
} from '../src/role-flip.js'

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-flip-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = path.join(root, 'source-state')
  const targetDir = path.join(root, 'target-state')
  await mkdir(targetDir, { recursive: true })
  const source = new RoleStateStore({ stateDir: sourceDir, localRole: 'source' })
  const target = new RoleStateStore({ stateDir: targetDir, localRole: 'target' })
  await source.ensure()
  await target.ensure()
  await writeFile(path.join(targetDir, 'activation-backup.json'), JSON.stringify({ schema: 'dsh-warm-standby/activation-backup@1' }))
  await writeFile(path.join(targetDir, 'workspace-files-apply-run.json'), JSON.stringify({ schema: 'dsh-warm-standby/workspace-files-apply-run@1' }))
  await writeFile(path.join(targetDir, 'activation-apply-run.json'), JSON.stringify({ schema: 'dsh-warm-standby/activation-apply-run@1' }))
  return { root, sourceDir, targetDir, source, target }
}

test('ownership flip fences source, claims target at generation+1 and leaves a valid role pair', async t => {
  const fixture = await setup(t)
  const activationId = 'activation-test-1'
  const fenced = await fenceSourceOwnership({ roleStore: fixture.source, activationId })
  assert.equal(fenced.state, 'fenced')
  assert.equal(fenced.owner, 'source')
  assert.equal(fenced.generation, 1)
  assert.equal(fenced.activationId, activationId)
  const again = await fenceSourceOwnership({ roleStore: fixture.source, activationId })
  assert.equal(again.activationId, activationId)

  const sourceFinal = await completeSourceOwnership({
    roleStore: fixture.source,
    activationId,
    claim: async ({ activationId: id, generation }) => {
      assert.equal(id, activationId)
      assert.equal(generation, 1)
      const claimed = await claimTargetOwnership({
        stateDir: fixture.targetDir,
        roleStore: fixture.target,
        activationId: id,
        generation,
        probe: async () => ({ dshProcessCount: 0 }),
      })
      assert.equal(claimed.state, 'active')
      assert.equal(claimed.owner, 'target')
      assert.equal(claimed.generation, 2)
    },
  })
  assert.equal(sourceFinal.state, 'fenced')
  assert.equal(sourceFinal.owner, 'target')
  assert.equal(sourceFinal.generation, 2)
  const targetRole = await fixture.target.read()
  assert.equal(targetRole.state, 'active')
  assert.equal(targetRole.owner, 'target')
  assert.equal(targetRole.generation, 2)
  assert.equal(targetRole.activationId, activationId)
  assert.equal(evaluateRolePair(sourceFinal, targetRole).ok, true)
})

test('failed target claim restores the source fenced state and target claim guards hold', async t => {
  const fixture = await setup(t)
  const activationId = 'activation-test-2'
  await fenceSourceOwnership({ roleStore: fixture.source, activationId })
  await assert.rejects(
    () => completeSourceOwnership({
      roleStore: fixture.source,
      activationId,
      claim: async () => {
        throw new Error('target refused')
      },
    }),
    error => error instanceof RoleFlipError && error.code === 'role_flip_target_claim_failed',
  )
  const sourceAfter = await fixture.source.read()
  assert.equal(sourceAfter.state, 'fenced')
  assert.equal(sourceAfter.owner, 'source')
  assert.equal(sourceAfter.generation, 1)
  assert.equal(sourceAfter.activationId, activationId)
  const targetBefore = await fixture.target.read()
  assert.equal(targetBefore.state, 'standby')
  assert.equal(targetBefore.generation, 1)

  await assert.rejects(
    () => claimTargetOwnership({
      stateDir: fixture.targetDir,
      roleStore: fixture.target,
      activationId,
      generation: 1,
      probe: async () => ({ dshProcessCount: 2 }),
    }),
    error => error instanceof RoleFlipError && error.code === 'role_flip_target_dsh_running',
  )
  await assert.rejects(
    () => claimTargetOwnership({
      stateDir: fixture.targetDir,
      roleStore: fixture.target,
      activationId,
      generation: 2,
      probe: async () => ({ dshProcessCount: 0 }),
    }),
    error => error instanceof RoleFlipError && error.code === 'role_flip_generation_mismatch',
  )
  await rm(path.join(fixture.targetDir, 'activation-apply-run.json'))
  await assert.rejects(
    () => claimTargetOwnership({
      stateDir: fixture.targetDir,
      roleStore: fixture.target,
      activationId,
      generation: 1,
      probe: async () => ({ dshProcessCount: 0 }),
    }),
    error => error instanceof RoleFlipError && error.code === 'role_flip_apply_steps_not_completed',
  )
  assert.equal((await fixture.target.read()).state, 'standby')
})
