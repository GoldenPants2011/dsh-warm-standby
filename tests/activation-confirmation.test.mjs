import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createActivationConfirmation,
  getActivationConfirmationStatus,
  readActivationConfirmation,
} from '../src/activation-confirmation.js'

test('activation confirmation records bounded validity and detects expiry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-confirmation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const now = new Date('2026-01-02T03:04:05.000Z')
  const record = await createActivationConfirmation({
    stateDir: root,
    generation: 1,
    sourceRole: { state: 'active', owner: 'source', generation: 1 },
    targetRole: { state: 'standby', owner: 'source', generation: 1 },
    fingerprints: { workspaceFiles: 'a'.repeat(64), targetStagingUpdatedAt: '2026-01-02T03:00:00.000Z' },
    prepared: { staging: { unchanged: true }, workspaceFiles: { files: 10 } },
    ttlMs: 60_000,
    now,
  })
  assert.equal(record.schema, 'dsh-warm-standby/activation-confirmation@1')
  assert.equal(record.createdAt, '2026-01-02T03:04:05.000Z')
  assert.equal(record.expiresAt, '2026-01-02T03:05:05.000Z')
  assert.equal(record.generation, 1)
  assert.equal(record.fingerprints.workspaceFiles, 'a'.repeat(64))
  assert.equal(record.prepared.workspaceFiles.files, 10)
  assert.match(record.note, /尚未停源/)
  assert.deepEqual(await readActivationConfirmation(root), record)
  const valid = await getActivationConfirmationStatus(root, new Date('2026-01-02T03:05:00.000Z'))
  assert.equal(valid.valid, true)
  assert.equal(valid.expired, false)
  const expired = await getActivationConfirmationStatus(root, new Date('2026-01-02T03:06:00.000Z'))
  assert.equal(expired.valid, false)
  assert.equal(expired.expired, true)
  assert.equal(await readActivationConfirmation(path.join(root, 'empty')), null)
})
