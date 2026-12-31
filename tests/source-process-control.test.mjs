import assert from 'node:assert/strict'
import test from 'node:test'
import {
  detectDshAncestor,
  SourceStopError,
  stopSourceDsh,
} from '../src/source-process-control.js'

test('stopSourceDsh normalizes stop results and passes sanitized timeouts', async () => {
  let seen = null
  const result = await stopSourceDsh({
    timeoutMs: 2000,
    pollMs: 250,
    runner: async options => {
      seen = options
      return { priorProcessCount: 3, forceStoppedCount: 2, remainingProcessCount: 0 }
    },
  })
  assert.deepEqual(seen, { timeoutMs: 2000, pollMs: 250 })
  assert.deepEqual(result, {
    priorProcessCount: 3,
    stoppedProcessCount: 2,
    remainingProcessCount: 0,
  })
})

test('stopSourceDsh rejects incomplete or failed stop results', async () => {
  await assert.rejects(
    () => stopSourceDsh({
      runner: async () => ({ priorProcessCount: 3, forceStoppedCount: 1 }),
    }),
    error => error instanceof SourceStopError && error.code === 'activation_source_stop_failed',
  )
  await assert.rejects(
    () => stopSourceDsh({
      runner: async () => {
        throw new Error('powershell unavailable')
      },
    }),
    error => error instanceof SourceStopError
      && error.code === 'activation_source_stop_failed'
      && /powershell unavailable/.test(error.message),
  )
})

test('detectDshAncestor reports inside/outside DSH process trees safely', async () => {
  const inside = await detectDshAncestor({
    pid: 1234,
    runner: async ({ pid }) => {
      assert.equal(pid, 1234)
      return { insideDsh: true, known: true }
    },
  })
  assert.deepEqual(inside, { insideDsh: true, known: true })
  const outside = await detectDshAncestor({
    pid: 1234,
    runner: async () => ({ insideDsh: false, known: true }),
  })
  assert.deepEqual(outside, { insideDsh: false, known: true })
  const unknown = await detectDshAncestor({
    runner: async () => ({ insideDsh: false, known: false }),
  })
  assert.deepEqual(unknown, { insideDsh: false, known: false })
  const failed = await detectDshAncestor({
    runner: async () => {
      throw new Error('query failed')
    },
  })
  assert.equal(failed.known, false)
  assert.equal(failed.insideDsh, false)
})
