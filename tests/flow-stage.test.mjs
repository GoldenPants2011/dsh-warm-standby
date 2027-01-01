import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  computeFlowActionLocks,
  computeFlowStageIndex,
  mirrorSourceRole,
  readSourceRoleMirror,
  readTargetFlowArtifacts,
} from '../src/flow-stage.js'
import { RoleStateStore, roleStateSummary } from '../src/role-state.js'

test('flow stage index uses shared target artifacts and roles consistently', () => {
  const activeSource = { state: 'active', owner: 'source', generation: 1 }
  const fencedSource = { state: 'fenced', owner: 'source', generation: 1, activationId: 'activation-1' }
  const standbyTarget = { state: 'standby', owner: 'source', generation: 1 }
  const activeTarget = { state: 'active', owner: 'target', generation: 2 }
  assert.equal(computeFlowStageIndex({}), 0)
  assert.equal(computeFlowStageIndex({ sourceRole: activeSource, targetRole: standbyTarget }), 2)
  assert.equal(computeFlowStageIndex({ sourceRole: activeSource, targetRole: standbyTarget, stagingExists: true }), 3)
  assert.equal(computeFlowStageIndex({
    sourceRole: activeSource,
    targetRole: standbyTarget,
    stagingExists: true,
    activationBackup: true,
  }), 4)
  assert.equal(computeFlowStageIndex({
    sourceRole: activeSource,
    targetRole: standbyTarget,
    stagingExists: true,
    activationBackup: true,
    applyRuns: { workspaceFiles: true, activation: false },
  }), 5)
  assert.equal(computeFlowStageIndex({ sourceRole: fencedSource, targetRole: standbyTarget }), 5)
  assert.equal(computeFlowStageIndex({ sourceRole: activeSource, targetRole: activeTarget }), 6)
})

test('source role mirror and target artifacts are read back without DSH content', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-flow-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  const roleStore = new RoleStateStore({ stateDir, localRole: 'source' })
  const sourceRole = await roleStore.ensure()
  const mirrored = await mirrorSourceRole(stateDir, sourceRole)
  assert.deepEqual(mirrored, roleStateSummary(sourceRole))
  assert.deepEqual(await readSourceRoleMirror(stateDir), roleStateSummary(sourceRole))
  assert.equal(await mirrorSourceRole(stateDir, { state: 'invalid' }), null)

  const initial = await readTargetFlowArtifacts(stateDir)
  assert.deepEqual(initial, {
    activationBackup: false,
    applyRuns: { workspaceFiles: false, activation: false },
  })
  await writeFile(path.join(stateDir, 'activation-backup.json'), JSON.stringify({ schema: 'dsh-warm-standby/activation-backup@1' }))
  await writeFile(path.join(stateDir, 'workspace-files-apply-run.json'), '{}')
  await writeFile(path.join(stateDir, 'activation-apply-run.json'), '{}')
  assert.deepEqual(await readTargetFlowArtifacts(stateDir), {
    activationBackup: true,
    applyRuns: { workspaceFiles: true, activation: true },
  })
})

test('flow action locks protect earlier stages once stage 06 starts', () => {
  const activeSource = { state: 'active', owner: 'source', generation: 1 }
  const fencedSource = { state: 'fenced', owner: 'source', generation: 1, activationId: 'activation-1' }
  const standbyTarget = { state: 'standby', owner: 'source', generation: 1 }
  const activeTarget = { state: 'active', owner: 'target', generation: 2 }

  let gates = computeFlowActionLocks({ sourceRole: activeSource, targetRole: standbyTarget })
  assert.equal(gates.stage06Started, false)
  assert.equal(gates.actions.stagingSync.locked, false)
  assert.equal(gates.actions.mappingEdit.locked, false)
  assert.equal(gates.actions.workspaceFilesApply.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.code, 'source_not_fenced')
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.equal(gates.actions.dshDataApply.code, 'source_not_fenced')

  gates = computeFlowActionLocks({ sourceRole: activeSource, targetRole: standbyTarget, applyRuns: { workspaceFiles: true } })
  assert.equal(gates.stage06Started, true)
  assert.equal(gates.writeStarted, true)
  assert.equal(gates.actions.stagingSync.locked, true)
  assert.equal(gates.actions.stagingSync.code, 'stage_locked')
  assert.equal(gates.actions.mappingEdit.locked, true)
  assert.equal(gates.actions.profileInstall.locked, true)
  assert.equal(gates.actions.activationBackup.locked, true)
  assert.equal(gates.actions.activationPrepare.locked, true)
  assert.equal(gates.actions.autoSync.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.code, 'source_not_fenced')
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.equal(gates.actions.dshDataApply.code, 'source_not_fenced')

  gates = computeFlowActionLocks({ sourceRole: activeSource, targetRole: standbyTarget, applyRuns: { activation: true } })
  assert.equal(gates.dshApplied, true)
  assert.equal(gates.actions.workspaceFilesApply.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.code, 'stage_locked_after_dsh_apply')
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.equal(gates.actions.dshDataApply.code, 'stage_locked_after_dsh_apply')

  gates = computeFlowActionLocks({ sourceRole: fencedSource, targetRole: standbyTarget })
  assert.equal(gates.fenced, true)
  assert.equal(gates.stage06Started, true)
  assert.equal(gates.actions.mappingEdit.locked, true)
  assert.equal(gates.actions.activationBackup.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.locked, false)
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.equal(gates.actions.dshDataApply.code, 'workspace_files_apply_required')

  gates = computeFlowActionLocks({
    sourceRole: fencedSource,
    targetRole: standbyTarget,
    applyRuns: { workspaceFiles: true },
  })
  assert.equal(gates.actions.workspaceFilesApply.locked, false)
  assert.equal(gates.actions.dshDataApply.locked, false)

  gates = computeFlowActionLocks({
    sourceRole: { ...fencedSource, generation: 2 },
    targetRole: standbyTarget,
    applyRuns: { workspaceFiles: true },
  })
  assert.equal(gates.actions.workspaceFilesApply.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.code, 'source_not_fenced')
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.equal(gates.actions.dshDataApply.code, 'source_not_fenced')

  gates = computeFlowActionLocks({ sourceRole: activeSource, targetRole: activeTarget })
  assert.equal(gates.targetActive, true)
  assert.equal(gates.actions.stagingSync.locked, true)
  assert.equal(gates.actions.workspaceFilesApply.locked, true)
  assert.equal(gates.actions.dshDataApply.locked, true)
  assert.match(gates.actions.workspaceFilesApply.message, /回切/)
})
