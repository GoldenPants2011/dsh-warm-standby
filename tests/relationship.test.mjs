import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  acceptPromotion,
  adoptPeerPromotion,
  assertValidRelationship,
  cancelPromotionIntent,
  completePromotionOnSender,
  createInitialRelationship,
  createPromotionIntent,
  evaluateStandbySender,
  evaluateRelationshipPair,
  isActiveNode,
  migrateLegacyRoleState,
  peerNodeId,
  planRelationshipReconciliation,
  RelationshipStore,
  relationshipSummary,
} from '../src/relationship.js'

const relation = {
  schema: 'dsh-warm-standby/relationship@1',
  relationshipId: 'pair-1',
  activeNodeId: 'source',
  epoch: 1,
  handover: null,
  updatedAt: '2027-01-01T00:00:00.000Z',
}

const sourceState = () => assertValidRelationship({ ...relation, nodeId: 'source' })
const targetState = () => assertValidRelationship({ ...relation, nodeId: 'target' })

test('relationship records fixed node identity and the active node', () => {
  const state = createInitialRelationship({ localNode: 'source', relationshipId: 'pair-1', now: '2027-01-01T00:00:00.000Z' })
  assert.equal(state.nodeId, 'source')
  assert.equal(state.activeNodeId, 'source')
  assert.equal(state.epoch, 1)
  assert.equal(state.handover, null)
  assert.equal(isActiveNode(state), true)
  assert.equal(isActiveNode(targetState()), false)
  assert.equal(peerNodeId('target'), 'source')
  assert.equal(peerNodeId('source'), 'target')
})

test('relationship validation rejects invalid identities, epochs and handover shapes', () => {
  assert.throws(() => assertValidRelationship({ ...sourceState(), schema: 'other' }), /模式版本/)
  assert.throws(() => assertValidRelationship({ ...sourceState(), nodeId: 'peer' }), /节点身份/)
  assert.throws(() => assertValidRelationship({ ...sourceState(), activeNodeId: 'peer' }), /活动节点/)
  assert.throws(() => assertValidRelationship({ ...sourceState(), epoch: 0 }), /代次/)
  const intent = createPromotionIntent(sourceState(), '2027-01-01T00:01:00.000Z')
  assert.throws(() => assertValidRelationship({ ...intent, handover: { ...intent.handover, toNodeId: 'source' } }), /提升目标/)
  assert.throws(() => assertValidRelationship({ ...intent, handover: { ...intent.handover, toEpoch: 5 } }), /源代次/)
  assert.throws(() => assertValidRelationship({ ...targetState(), handover: intent.handover }), /只有当前活动节点/)
})

test('a matched relationship pair has no blockers and detects split brain', () => {
  const ok = evaluateRelationshipPair(sourceState(), targetState())
  assert.equal(ok.ok, true)
  assert.equal(ok.adopt, false)
  const split = evaluateRelationshipPair(
    { ...sourceState(), activeNodeId: 'source' },
    { ...targetState(), activeNodeId: 'target' },
  )
  assert.equal(split.ok, false)
  assert.ok(split.blockers.some(item => item.code === 'relationship_split_brain'))
  const other = evaluateRelationshipPair(sourceState(), { ...targetState(), relationshipId: 'pair-2' })
  assert.ok(other.blockers.some(item => item.code === 'relationship_id_mismatch'))
})

test('promotion follows a two-phase commit and the old active adopts the result', () => {
  const source = sourceState()
  const intent = createPromotionIntent(source, '2027-01-01T00:01:00.000Z')
  assert.equal(intent.epoch, 1)
  assert.equal(intent.activeNodeId, 'source')
  assert.equal(intent.handover.phase, 'promoting')
  assert.equal(intent.handover.toNodeId, 'target')
  assert.equal(intent.handover.toEpoch, 2)

  const promoted = acceptPromotion({
    receiverState: targetState(),
    senderState: intent,
    promotion: intent.handover,
    dshProcessCount: 0,
    standbyFresh: true,
    now: '2027-01-01T00:02:00.000Z',
  })
  assert.equal(promoted.activeNodeId, 'target')
  assert.equal(promoted.epoch, 2)
  assert.equal(promoted.handover, null)

  const pairBeforeCommit = evaluateRelationshipPair(intent, promoted)
  assert.equal(pairBeforeCommit.ok, true)
  assert.equal(pairBeforeCommit.adopt, true)

  const adopted = adoptPeerPromotion(intent, promoted, '2027-01-01T00:02:30.000Z')
  assert.equal(adopted.nodeId, 'source')
  assert.equal(adopted.activeNodeId, 'target')
  assert.equal(adopted.epoch, 2)
  assert.equal(adopted.handover, null)

  const settled = evaluateRelationshipPair(adopted, promoted)
  assert.equal(settled.ok, true)
  assert.equal(settled.adopt, false)

  const finalSender = completePromotionOnSender(intent, promoted, '2027-01-01T00:03:00.000Z')
  assert.equal(finalSender.activeNodeId, adopted.activeNodeId)
  assert.equal(finalSender.epoch, adopted.epoch)
  assert.equal(finalSender.handover, null)
})

test('promotion is blocked without a matching intent, fresh standby data and stopped receiver DSH', () => {
  const intent = createPromotionIntent(sourceState())
  const base = {
    receiverState: targetState(),
    senderState: intent,
    promotion: intent.handover,
    dshProcessCount: 0,
    standbyFresh: true,
  }
  assert.throws(() => acceptPromotion({ ...base, receiverState: sourceState() }), error => error.code === 'promotion_receiver_not_standby')
  assert.throws(() => acceptPromotion({ ...base, senderState: { ...sourceState(), handover: null } }), error => error.code === 'promotion_intent_missing')
  assert.throws(() => acceptPromotion({ ...base, promotion: { ...intent.handover, id: 'other' } }), error => error.code === 'promotion_intent_mismatch')
  assert.throws(() => acceptPromotion({ ...base, senderState: { ...sourceState(), handover: null } }), /提升意图/)
  assert.throws(() => acceptPromotion({ ...base, dshProcessCount: 2 }), error => error.code === 'promotion_standby_dsh_running')
  assert.throws(() => acceptPromotion({ ...base, standbyFresh: false }), error => error.code === 'promotion_standby_not_refreshed')
  assert.throws(() => acceptPromotion({ ...base, receiverState: { ...targetState(), epoch: 3 } }), error => error.code === 'promotion_epoch_mismatch')
  const notActive = { ...sourceState(), activeNodeId: 'target' }
  assert.throws(() => acceptPromotion({ ...base, senderState: notActive }), error => error.code === 'promotion_sender_not_active')
  assert.throws(
    () => completePromotionOnSender({ ...sourceState(), epoch: 2 }, { ...targetState(), epoch: 2, activeNodeId: 'target' }),
    error => error.code === 'promotion_intent_missing',
  )
})

test('unplanned epoch differences and mismatched results are refused', () => {
  const split = evaluateRelationshipPair(sourceState(), { ...targetState(), epoch: 4 })
  assert.equal(split.ok, false)
  assert.ok(split.blockers.some(item => item.code === 'relationship_epoch_mismatch'))

  const intent = createPromotionIntent(sourceState())
  const promoted = acceptPromotion({
    receiverState: targetState(),
    senderState: intent,
    promotion: intent.handover,
    dshProcessCount: 0,
    standbyFresh: true,
  })
  assert.throws(
    () => adoptPeerPromotion(intent, { ...promoted, epoch: 5 }),
    error => error.code === 'relationship_adopt_not_allowed',
  )
  assert.throws(
    () => completePromotionOnSender(intent, { ...promoted, epoch: 5 }),
    error => error.code === 'promotion_result_invalid',
  )
  assert.equal(cancelPromotionIntent(intent).handover, null)
})

test('relationship store round-trips local state and refuses uninitialized use', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relationship-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new RelationshipStore({ stateDir: dir, nodeId: 'source' })
  await assert.rejects(() => store.ensure(), error => error.code === 'relationship_not_initialized')
  const written = await store.write(createInitialRelationship({ localNode: 'source', relationshipId: 'pair-1', epoch: 5 }))
  const read = await store.read()
  assert.deepEqual(read, written)
  assert.equal(relationshipSummary(read).activeNodeId, 'source')
  await assert.rejects(() => store.write(createInitialRelationship({ localNode: 'target' })), /节点身份/)
})

test('standby writes require an active peer in the same relationship and epoch', () => {
  const target = targetState()
  const activeSender = { ...sourceState(), updatedAt: new Date().toISOString() }
  assert.equal(evaluateStandbySender({ localState: target, senderState: activeSender }).ok, true)

  let result = evaluateStandbySender({ localState: { ...target, activeNodeId: 'target' }, senderState: activeSender })
  assert.equal(result.ok, false)
  assert.ok(result.blockers.some(item => item.code === 'relationship_local_not_standby'))

  result = evaluateStandbySender({ localState: target, senderState: { ...activeSender, activeNodeId: 'target' } })
  assert.ok(result.blockers.some(item => item.code === 'relationship_sender_not_active'))

  const intent = createPromotionIntent(sourceState())
  result = evaluateStandbySender({ localState: target, senderState: intent })
  assert.ok(result.blockers.some(item => item.code === 'relationship_sender_handover'))

  result = evaluateStandbySender({ localState: target, senderState: { ...activeSender, epoch: 4 } })
  assert.ok(result.blockers.some(item => item.code === 'relationship_epoch_mismatch'))
})

test('reconciliation only follows a peer that committed the planned promotion', () => {
  const intent = createPromotionIntent(sourceState())
  const promoted = {
    ...targetState(),
    activeNodeId: 'target',
    epoch: 2,
  }
  const plan = planRelationshipReconciliation(intent, promoted)
  assert.equal(plan.adopted, true)
  assert.equal(plan.state.activeNodeId, 'target')
  assert.equal(plan.state.epoch, 2)
  assert.equal(plan.state.handover, null)

  const unrelated = planRelationshipReconciliation(sourceState(), { ...targetState(), epoch: 5 })
  assert.equal(unrelated.adopted, false)
  assert.ok(unrelated.blockers.length > 0)
})

test('legacy role state migrates only a clean active/standby pair with a shared relationship id', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relationship-migrate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'role-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    owner: 'source',
    generation: 5,
    state: 'active',
    updatedAt: '2027-01-01T00:00:00.000Z',
  }))
  await writeFile(path.join(dir, 'setup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/setup@1',
    version: 1,
    role: 'source',
    displayName: 'node-a',
    deviceId: 'device-a',
    pairedAt: '2027-01-01T00:00:00.000Z',
    linkKeyFile: path.join(dir, 'pairing-link-key.txt'),
    peerUrl: 'http://192.0.2.10:43170',
    uiPort: 43160,
    peer: { role: 'target', displayName: 'node-b', deviceId: 'device-b', address: '192.0.2.10', linkPort: 43170 },
  }))
  const migrated = await migrateLegacyRoleState(dir, 'source')
  assert.equal(migrated.nodeId, 'source')
  assert.equal(migrated.activeNodeId, 'source')
  assert.equal(migrated.epoch, 5)
  assert.equal(migrated.handover, null)
  const targetDir = path.join(dir, 'target')
  await import('node:fs/promises').then(fs => fs.mkdir(targetDir, { recursive: true }))
  await writeFile(path.join(targetDir, 'role-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'target',
    owner: 'source',
    generation: 5,
    state: 'standby',
    updatedAt: '2027-01-01T00:00:00.000Z',
  }))
  await writeFile(path.join(targetDir, 'setup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/setup@1',
    version: 1,
    role: 'target',
    displayName: 'node-b',
    deviceId: 'device-b',
    pairedAt: '2027-01-01T00:00:00.000Z',
    linkKeyFile: path.join(targetDir, 'pairing-link-key.txt'),
    peerUrl: null,
    uiPort: 43171,
    linkPort: 43170,
    listenHost: '0.0.0.0',
    peer: { role: 'source', displayName: 'node-a', deviceId: 'device-a', address: null },
  }))
  const migratedTarget = await migrateLegacyRoleState(targetDir, 'target')
  assert.equal(migratedTarget.relationshipId, migrated.relationshipId)
  assert.equal(migratedTarget.activeNodeId, 'source')
  assert.equal(migratedTarget.epoch, 5)

  await writeFile(path.join(dir, 'role-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    owner: 'source',
    generation: 5,
    state: 'fenced',
    activationId: 'activation-1',
    updatedAt: '2027-01-01T00:00:00.000Z',
  }))
  await assert.rejects(() => migrateLegacyRoleState(dir, 'source'), error => error.code === 'relationship_migration_unsupported')
})
