import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createNodeConsole } from '../src/console-server.js'
import { createReceiverServer } from '../src/receiver-server.js'
import {
  createInitialRelationship,
  createPromotionIntent,
  RelationshipStore,
} from '../src/relationship.js'

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

test('old active adopts an already-committed promotion after the promotion response is lost', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-promotion-recovery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceStateDir = path.join(root, 'source-state')
  const targetStateDir = path.join(root, 'target-state')
  await mkdir(sourceStateDir, { recursive: true })
  await mkdir(targetStateDir, { recursive: true })
  const relationshipId = 'pair-recovery'
  const sourceStore = new RelationshipStore({ stateDir: sourceStateDir, nodeId: 'source' })
  const targetStore = new RelationshipStore({ stateDir: targetStateDir, nodeId: 'target' })
  const initialSource = createInitialRelationship({ localNode: 'source', relationshipId, now: '2027-01-01T00:00:00.000Z' })
  const intent = createPromotionIntent(initialSource, '2027-01-01T00:01:00.000Z')
  await sourceStore.write(intent)
  // The standby already committed epoch+1, but the old active never received the reply.
  const committedTarget = {
    ...createInitialRelationship({ localNode: 'target', relationshipId, now: '2027-01-01T00:00:00.000Z' }),
    activeNodeId: 'target',
    epoch: 2,
    handover: null,
    updatedAt: '2027-01-01T00:02:00.000Z',
  }
  await targetStore.write(committedTarget)

  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await import('node:fs/promises').then(fs => fs.writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8'))
  const targetReceiver = createReceiverServer({
    stateDir: targetStateDir,
    nodeId: 'target',
    relationshipStore: targetStore,
    linkKey,
    systemProbe: async () => ({ dshProcessCount: 0 }),
  })
  const targetPort = await listen(targetReceiver)
  t.after(() => new Promise(resolve => targetReceiver.close(() => resolve())))
  const sourceConsole = createNodeConsole({
    stateDir: sourceStateDir,
    nodeId: 'source',
    relationshipStore: sourceStore,
    peerUrl: `http://127.0.0.1:${targetPort}`,
    linkKeyFile: keyFile,
    systemProbe: async () => ({ dshProcessCount: 0 }),
  })
  await listen(sourceConsole)
  t.after(() => new Promise(resolve => sourceConsole.close(() => resolve())))

  const peer = await sourceConsole.refreshPeerStatus()
  assert.equal(peer.error, null)
  const adopted = await sourceStore.read()
  assert.equal(adopted.activeNodeId, 'target')
  assert.equal(adopted.epoch, 2)
  assert.equal(adopted.handover, null)
  const target = await targetStore.read()
  assert.equal(target.activeNodeId, 'target')
  assert.equal(target.epoch, 2)
})
