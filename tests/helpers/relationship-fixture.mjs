import { createInitialRelationship, RelationshipStore, relationshipSummary } from '../../src/relationship.js'

export function senderRelationship(relationshipId = 'pair-test', epoch = 1) {
  return relationshipSummary(createInitialRelationship({
    localNode: 'source',
    activeNodeId: 'source',
    relationshipId,
    epoch,
    now: '2027-01-01T00:00:00.000Z',
  }))
}

export async function prepareRelationshipPair({
  noStoreStateDir,
  receiverStore = null,
  nodeId = 'target',
  relationshipId = 'pair-test',
  epoch = 1,
}) {
  const senderState = createInitialRelationship({
    localNode: 'source',
    activeNodeId: 'source',
    relationshipId,
    epoch,
    now: '2027-01-01T00:00:00.000Z',
  })
  let receiverRelationshipStore = receiverStore
  if (!receiverRelationshipStore) {
    if (!noStoreStateDir) throw new Error('noStoreStateDir is required when receiverStore is absent')
    receiverRelationshipStore = new RelationshipStore({ stateDir: noStoreStateDir, nodeId })
    await receiverRelationshipStore.write(createInitialRelationship({
      localNode: nodeId,
      activeNodeId: 'source',
      relationshipId,
      epoch,
      now: '2027-01-01T00:00:00.000Z',
    }))
  }
  return {
    senderState,
    sender: relationshipSummary(senderState),
    receiverRelationshipStore,
  }
}
