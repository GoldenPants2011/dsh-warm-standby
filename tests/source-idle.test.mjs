import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkSourceIdle, snapshotDshActivity } from '../src/source-idle.js'

function fakeClock() {
  const state = { time: 0 }
  return {
    state,
    now: () => state.time,
    sleep: async ms => {
      state.time += ms
    },
  }
}

test('checkSourceIdle waits for a quiet window when the DSH data snapshot is stable', async () => {
  const clock = fakeClock()
  let calls = 0
  const result = await checkSourceIdle({
    dshHome: 'X:\\unused-in-fake',
    quietMs: 50,
    timeoutMs: 200,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
    snapshot: async () => {
      calls += 1
      return { signature: 'stable', fileCount: 3 }
    },
  })
  assert.equal(result.idle, true)
  assert.equal(result.quietMs, 50)
  assert.equal(result.fileCount, 3)
  assert.equal(result.observedChanges, 0)
  assert.ok(calls >= 2)
  assert.ok(clock.state.time >= 50)
})

test('checkSourceIdle returns not idle when changes keep resetting the quiet window', async () => {
  const clock = fakeClock()
  let calls = 0
  const result = await checkSourceIdle({
    dshHome: 'X:\\unused-in-fake',
    quietMs: 50,
    timeoutMs: 100,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
    snapshot: async () => {
      calls += 1
      return { signature: `changing-${calls}`, fileCount: 1 }
    },
  })
  assert.equal(result.idle, false)
  assert.ok(result.observedChanges > 0)
  assert.ok(clock.state.time >= 100)
})

test('checkSourceIdle can be explicitly skipped with quietMs 0', async () => {
  const result = await checkSourceIdle({
    dshHome: 'X:\\unused-in-fake',
    quietMs: 0,
    snapshot: async () => {
      throw new Error('snapshot should not be called')
    },
  })
  assert.equal(result.idle, true)
  assert.equal(result.skipped, true)
  assert.equal(result.quietMs, 0)
})

test('snapshotDshActivity only records DSH runtime metadata and detects new files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-source-idle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, 'dsh')
  await mkdir(path.join(dshHome, 'sessions', 'group'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await writeFile(path.join(dshHome, 'sessions', 'group', 'session.v4.jsonl.zstd'), 'synthetic-session')
  await writeFile(path.join(dshHome, 'storages', 'workspace.json'), '{}')
  const before = await snapshotDshActivity({ dshHome })
  assert.equal(before.fileCount, 2)
  assert.equal(before.signature.includes('session.v4.jsonl.zstd'), true)
  assert.equal(before.signature.includes('workspace.json'), true)
  await writeFile(path.join(dshHome, 'attachments', 'new-attachment'), 'new')
  const after = await snapshotDshActivity({ dshHome })
  assert.equal(after.fileCount, 3)
  assert.notEqual(after.signature, before.signature)
  const missing = await snapshotDshActivity({ dshHome: path.join(root, 'missing') })
  assert.equal(missing.fileCount, 0)
})
