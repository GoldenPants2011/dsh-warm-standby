import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { alignRoleSwitchCache, activeSenderRelationship } from '../src/role-switch-cache.js'
import { PROFILE_STAGING_SCHEMA } from '../src/profile-sync.js'
import { STAGING_STATE_SCHEMA } from '../src/staging-engine.js'
import { WORKSPACE_FILES_STAGING_SCHEMA } from '../src/workspace-files-sync.js'

const STATE_FILES = [
  ['staging-state.json', STAGING_STATE_SCHEMA],
  ['workspace-files-staging-state.json', WORKSPACE_FILES_STAGING_SCHEMA],
  ['profile-staging-state.json', PROFILE_STAGING_SCHEMA],
]

function relationship(nodeId, epoch, relationshipId = 'rel-1') {
  return {
    schema: 'dsh-warm-standby/relationship@1',
    nodeId,
    relationshipId,
    activeNodeId: nodeId,
    epoch,
    handover: null,
    updatedAt: '2027-01-01T00:00:00.000Z',
  }
}

async function writeStates(stateDir, value) {
  await mkdir(stateDir, { recursive: true })
  for (const [file, schema] of STATE_FILES) {
    await writeFile(path.join(stateDir, file), JSON.stringify({ schema, ...value }), 'utf8')
  }
}

async function readStates(stateDir) {
  const result = {}
  for (const [file] of STATE_FILES) {
    result[file] = JSON.parse(await readFile(path.join(stateDir, file), 'utf8'))
  }
  return result
}

test('receiver adopts a reusable local mirror only for the peer in the next epoch', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  await writeStates(root, { relationship: relationship('source', 1), roleSwitchReusable: true })
  const sender = relationship('target', 2)
  let outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: sender,
    trusted: false,
    localNodeId: 'source',
  })
  assert.deepEqual(outcomes, { staging: 'adopted', workspace: 'adopted', profile: 'adopted' })
  let states = await readStates(root)
  for (const [file] of STATE_FILES) {
    assert.equal(states[file].relationship.nodeId, 'target', file)
    assert.equal(states[file].relationship.epoch, 2, file)
    assert.equal(states[file].roleSwitchReusable, true, file)
  }

  // Same node is not a role switch.
  await writeStates(root, { relationship: relationship('source', 1), roleSwitchReusable: true })
  outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: relationship('source', 2),
    trusted: false,
    localNodeId: 'source',
  })
  assert.deepEqual(outcomes, { staging: 'mismatch', workspace: 'mismatch', profile: 'mismatch' })
  states = await readStates(root)
  assert.equal(states['staging-state.json'].relationship.nodeId, 'source')

  // A two-epoch jump, a non-reusable cache and an unrelated relationship do not qualify.
  await writeStates(root, { relationship: relationship('source', 1), roleSwitchReusable: true })
  outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: relationship('target', 3),
    trusted: false,
    localNodeId: 'source',
  })
  assert.equal(outcomes.staging, 'mismatch')
  await writeStates(root, { relationship: relationship('source', 1), roleSwitchReusable: false })
  outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: relationship('target', 2),
    trusted: false,
    localNodeId: 'source',
  })
  assert.equal(outcomes.staging, 'mismatch')
  outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: relationship('target', 2, 'rel-2'),
    trusted: false,
    localNodeId: 'source',
  })
  assert.equal(outcomes.staging, 'mismatch')
})

test('trusted local alignment re-keys its own cache across pairings and marks it reusable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-cache-trusted-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeStates(root, { relationship: relationship('source', 1, 'old-pair'), roleSwitchReusable: false })
  const sender = relationship('target', 2, 'new-pair')
  const outcomes = await alignRoleSwitchCache({
    stateDir: root,
    relationship: sender,
    trusted: true,
    localNodeId: 'source',
  })
  assert.deepEqual(outcomes, { staging: 'adopted', workspace: 'adopted', profile: 'adopted' })
  const states = await readStates(root)
  for (const [file] of STATE_FILES) {
    assert.equal(states[file].relationship.relationshipId, 'new-pair', file)
    assert.equal(states[file].relationship.nodeId, 'target', file)
    assert.equal(states[file].roleSwitchReusable, true, file)
  }

  const senderFromActive = activeSenderRelationship({
    nodeId: 'source',
    activeNodeId: 'target',
    relationshipId: 'new-pair',
    epoch: 2,
    updatedAt: '2027-01-01T00:00:01.000Z',
  })
  assert.equal(senderFromActive.nodeId, 'target')
  assert.equal(senderFromActive.activeNodeId, 'target')
  assert.equal(senderFromActive.handover, null)
})
