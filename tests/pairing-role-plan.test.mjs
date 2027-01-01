import assert from 'node:assert/strict'
import test from 'node:test'
import { createPairingSession } from '../src/pairing-protocol.js'
import { planPairingRoles } from '../src/pairing-role-plan.js'
import { deriveRelationshipId } from '../src/setup-config.js'

function invites() {
  const source = createPairingSession({ role: 'source', displayName: 'Node A', ttlMs: 60000 })
  const target = createPairingSession({
    role: 'target',
    displayName: 'Node B',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60000,
  })
  return { sourceInvite: source.invite, targetInvite: target.invite }
}

test('two new nodes plan one shared relationship with node A initially active at epoch 1', () => {
  const { sourceInvite, targetInvite } = invites()
  const plan = planPairingRoles({ sourceInvite, targetInvite })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.blockers, [])
  assert.deepEqual(plan.relationship, {
    relationshipId: deriveRelationshipId(sourceInvite.deviceId, targetInvite.deviceId),
    activeNodeId: 'source',
    epoch: 1,
  })
})

test('nodes with an existing relationship or historical role state must not silently re-pair', () => {
  const { sourceInvite, targetInvite } = invites()
  const historicalSource = {
    ...sourceInvite,
    terminalKind: 'historical',
    roleState: { state: 'active', owner: 'source', generation: 3 },
  }
  let plan = planPairingRoles({ sourceInvite: historicalSource, targetInvite })
  assert.equal(plan.ok, false)
  assert.ok(plan.blockers.some(item => item.code === 'pairing_source_existing_relationship'))

  plan = planPairingRoles({
    sourceInvite,
    targetInvite: {
      ...targetInvite,
      terminalKind: 'historical',
      roleState: { state: 'standby', owner: 'source', generation: 3 },
    },
  })
  assert.equal(plan.ok, false)
  assert.ok(plan.blockers.some(item => item.code === 'pairing_target_existing_relationship'))
})

test('same-role candidates are rejected by the pairing protocol', () => {
  const { sourceInvite, targetInvite } = invites()
  assert.throws(
    () => planPairingRoles({ sourceInvite, targetInvite: { ...sourceInvite } }),
    /配对角色/,
  )
  assert.throws(
    () => planPairingRoles({ sourceInvite: targetInvite, targetInvite }),
    /配对角色/,
  )
})
