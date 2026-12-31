import assert from 'node:assert/strict'
import test from 'node:test'
import { createPairingSession } from '../src/pairing-protocol.js'
import { planPairingRoles } from '../src/pairing-role-plan.js'

function sourceInvite({ terminalKind = 'new', roleState = null } = {}) {
  return createPairingSession({
    role: 'source',
    displayName: 'Source workstation',
    ttlMs: 60_000,
    terminalKind,
    roleState,
  }).invite
}

function targetInvite({ terminalKind = 'new', roleState = null } = {}) {
  return createPairingSession({
    role: 'target',
    displayName: 'Target workstation',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
    terminalKind,
    roleState,
  }).invite
}

const historicalSourceActive = { state: 'active', owner: 'source', generation: 3 }
const historicalSourceFenced = { state: 'fenced', owner: 'source', generation: 3 }
const historicalTargetStandby = { state: 'standby', owner: 'source', generation: 3 }

test('two new terminals start at generation 1 and plan explicit seeds for both sides', () => {
  const plan = planPairingRoles({
    sourceInvite: sourceInvite(),
    targetInvite: targetInvite(),
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.blockers, [])
  assert.deepEqual(plan.warnings, [])
  assert.deepEqual(plan.source.seed, { state: 'active', owner: 'source', generation: 1 })
  assert.deepEqual(plan.target.seed, { state: 'standby', owner: 'source', generation: 1 })
  assert.equal(plan.source.unchanged, false)
  assert.equal(plan.target.unchanged, false)
})

test('a historical active source can seed a brand-new target with the same generation', () => {
  const plan = planPairingRoles({
    sourceInvite: sourceInvite({ terminalKind: 'historical', roleState: historicalSourceActive }),
    targetInvite: targetInvite(),
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.source.seed, null)
  assert.equal(plan.source.unchanged, true)
  assert.deepEqual(plan.target.seed, { state: 'standby', owner: 'source', generation: 3 })
  assert.deepEqual(plan.source.finalState, historicalSourceActive)
  assert.equal(plan.warnings.some(item => item.code === 'pairing_replaces_existing_peer'), true)
})

test('a brand-new source can adopt the generation of a historical standby target', () => {
  const plan = planPairingRoles({
    sourceInvite: sourceInvite(),
    targetInvite: targetInvite({ terminalKind: 'historical', roleState: historicalTargetStandby }),
  })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.source.seed, { state: 'active', owner: 'source', generation: 3 })
  assert.equal(plan.target.seed, null)
  assert.equal(plan.target.unchanged, true)
  assert.equal(plan.warnings.some(item => item.code === 'pairing_replaces_existing_peer'), true)
})

test('historical terminals may pair only when their existing role states form a valid pair', () => {
  const plan = planPairingRoles({
    sourceInvite: sourceInvite({ terminalKind: 'historical', roleState: historicalSourceActive }),
    targetInvite: targetInvite({ terminalKind: 'historical', roleState: historicalTargetStandby }),
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.source.seed, null)
  assert.equal(plan.target.seed, null)

  const mismatched = planPairingRoles({
    sourceInvite: sourceInvite({
      terminalKind: 'historical',
      roleState: { state: 'active', owner: 'source', generation: 3 },
    }),
    targetInvite: targetInvite({
      terminalKind: 'historical',
      roleState: { state: 'standby', owner: 'source', generation: 2 },
    }),
  })
  assert.equal(mismatched.ok, false)
  assert.ok(mismatched.blockers.some(item => item.code === 'role_state_generation_mismatch'))

  const activeTarget = planPairingRoles({
    sourceInvite: sourceInvite({
      terminalKind: 'historical',
      roleState: { state: 'fenced', owner: 'target', generation: 3 },
    }),
    targetInvite: targetInvite({
      terminalKind: 'historical',
      roleState: { state: 'active', owner: 'target', generation: 3 },
    }),
  })
  assert.equal(activeTarget.ok, true)
})

test('unsafe replacement or transitional historical states are blocked', () => {
  const fencedSource = planPairingRoles({
    sourceInvite: sourceInvite({ terminalKind: 'historical', roleState: historicalSourceFenced }),
    targetInvite: targetInvite(),
  })
  assert.equal(fencedSource.ok, false)
  assert.ok(fencedSource.blockers.some(item => item.code === 'pairing_historical_source_not_active'))

  const activeTarget = planPairingRoles({
    sourceInvite: sourceInvite(),
    targetInvite: targetInvite({
      terminalKind: 'historical',
      roleState: { state: 'active', owner: 'target', generation: 3 },
    }),
  })
  assert.equal(activeTarget.ok, false)
  assert.ok(activeTarget.blockers.some(item => item.code === 'pairing_historical_target_not_standby'))

  const activating = planPairingRoles({
    sourceInvite: sourceInvite({
      terminalKind: 'historical',
      roleState: { state: 'fenced', owner: 'source', generation: 3 },
    }),
    targetInvite: targetInvite({
      terminalKind: 'historical',
      roleState: { state: 'activating', owner: 'source', generation: 3 },
    }),
  })
  assert.equal(activating.ok, false)
  assert.ok(activating.blockers.some(item => item.code === 'pairing_transition_unsupported'))
})
