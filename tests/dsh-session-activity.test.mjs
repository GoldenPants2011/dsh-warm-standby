import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDshSessionActivityDetector } from '../src/dsh-session-activity.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
let sequence = 0

function event(type, data = {}, time = Date.now()) {
  sequence += 1
  return { type, seq: sequence, time, data }
}

function frame(events) {
  const text = events.map(item => JSON.stringify(item)).join('\n') + '\n'
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

async function createFixture(t, name = 'session-a') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, '.dsh')
  const file = path.join(dshHome, 'sessions', '--group--', `session-${name}`, 'session.v4.jsonl.zstd')
  await mkdir(path.dirname(file), { recursive: true })
  return { root, dshHome, file }
}

test('session detector treats an open turn as busy while no bytes are written', async t => {
  const fixture = await createFixture(t)
  const detector = createDshSessionActivityDetector({ dshHome: fixture.dshHome })
  await writeFile(fixture.file, frame([event('turn/start', { turn: 1 })]))
  let result = await detector.refresh()
  assert.equal(result.ok, true)
  assert.equal(result.busy, true)
  assert.equal(result.reason, 'active-turn')
  assert.equal(result.activeTurns, 1)
  assert.equal(result.runningJobs, 0)
  assert.equal(result.activeTurnDetails[0].turn, 1)

  result = await detector.refresh()
  assert.equal(result.busy, true)
  assert.equal(result.activeTurns, 1)

  await appendFile(fixture.file, frame([event('turn/end', { turn: 1, reason: { kind: 'completed' } })]))
  result = await detector.refresh()
  assert.equal(result.ok, true)
  assert.equal(result.busy, false)
  assert.equal(result.reason, 'idle')
  assert.equal(result.activeTurns, 0)

  await appendFile(fixture.file, frame([event('turn/start', { turn: 2 })]))
  result = await detector.refresh()
  assert.equal(result.busy, true)
  assert.equal(result.activeTurnDetails[0].turn, 2)
})

test('session detector keeps background jobs busy after a turn ends until job/settled', async t => {
  const fixture = await createFixture(t)
  const detector = createDshSessionActivityDetector({ dshHome: fixture.dshHome })
  await writeFile(fixture.file, frame([
    event('turn/start', { turn: 1 }),
    event('job/registered', { jobId: 'job-1', kind: 'pwsh', startedAt: Date.now() }),
  ]))
  let result = await detector.refresh()
  assert.equal(result.busy, true)
  assert.equal(result.activeTurns, 1)
  assert.equal(result.runningJobs, 1)
  assert.equal(result.reason, 'active-turn-and-background-jobs')

  await appendFile(fixture.file, frame([event('turn/end', { turn: 1 })]))
  result = await detector.refresh()
  assert.equal(result.busy, true)
  assert.equal(result.activeTurns, 0)
  assert.equal(result.runningJobs, 1)
  assert.equal(result.reason, 'background-jobs')
  assert.equal(result.runningJobDetails[0].jobId, 'job-1')

  await appendFile(fixture.file, frame([event('job/settled', { jobId: 'job-1' })]))
  result = await detector.refresh()
  assert.equal(result.busy, false)
  assert.equal(result.reason, 'idle')
  assert.equal(result.runningJobs, 0)

  await appendFile(fixture.file, frame([
    event('turn/start', { turn: 2 }),
    event('job/registered', { jobId: 'job-2', kind: 'pwsh' }),
    event('job/settled', { jobId: 'job-2' }),
    event('turn/end', { turn: 2 }),
  ]))
  result = await detector.refresh()
  assert.equal(result.busy, false)
  assert.equal(result.runningJobs, 0)
})

test('session detector resumes an incomplete trailing frame without losing state', async t => {
  const fixture = await createFixture(t)
  const detector = createDshSessionActivityDetector({ dshHome: fixture.dshHome })
  await writeFile(fixture.file, frame([event('turn/start', { turn: 3 })]))
  let result = await detector.refresh()
  assert.equal(result.busy, true)

  const tail = frame([event('turn/end', { turn: 3 })])
  await appendFile(fixture.file, tail.subarray(0, 5))
  result = await detector.refresh()
  assert.equal(result.ok, true)
  assert.equal(result.busy, true)
  assert.equal(result.activeTurns, 1)

  await appendFile(fixture.file, tail.subarray(5))
  result = await detector.refresh()
  assert.equal(result.busy, false)
  assert.equal(result.activeTurns, 0)
})

test('session detector combines sessions and reports unreadable logs as not ok', async t => {
  const fixture = await createFixture(t, 'one')
  const detector = createDshSessionActivityDetector({ dshHome: fixture.dshHome })
  const second = path.join(fixture.dshHome, 'sessions', '--group--', 'session-two', 'session.v4.jsonl.zstd')
  await mkdir(path.dirname(second), { recursive: true })
  await writeFile(fixture.file, frame([event('turn/start', { turn: 1 }), event('turn/end', { turn: 1 })]))
  await writeFile(second, frame([event('turn/start', { turn: 9 })]))
  let result = await detector.refresh()
  assert.equal(result.ok, true)
  assert.equal(result.busy, true)
  assert.equal(result.sessions, 2)
  assert.equal(result.activeTurns, 1)

  const corrupt = path.join(fixture.dshHome, 'sessions', '--group--', 'session-bad', 'session.v4.jsonl.zstd')
  await mkdir(path.dirname(corrupt), { recursive: true })
  await writeFile(corrupt, Buffer.from('not a zstd frame'))
  result = await detector.refresh()
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].message, /read|frame|Zstandard|magic/i)
})

test('session detector ignores stale orphan turn and job events after the threshold', async t => {
  const fixture = await createFixture(t)
  const currentTime = 1_000_000_000
  const detector = createDshSessionActivityDetector({
    dshHome: fixture.dshHome,
    staleAfterMs: 60_000,
    now: () => currentTime,
  })
  const oldTime = currentTime - 5 * 60_000
  await writeFile(fixture.file, frame([
    event('turn/start', { turn: 7 }, oldTime),
    event('job/registered', { jobId: 'stale-job', kind: 'pwsh', startedAt: oldTime }, oldTime),
  ]))
  let result = await detector.refresh()
  assert.equal(result.ok, true)
  assert.equal(result.busy, false)
  assert.equal(result.activeTurns, 0)
  assert.equal(result.runningJobs, 0)
  assert.equal(result.ignoredStaleTurns, 1)
  assert.equal(result.ignoredStaleJobs, 1)

  const recentTime = currentTime - 1000
  await appendFile(fixture.file, frame([
    event('turn/start', { turn: 8 }, recentTime),
    event('job/registered', { jobId: 'recent-job', kind: 'pwsh', startedAt: recentTime }, recentTime),
  ]))
  result = await detector.refresh()
  assert.equal(result.busy, true)
  assert.equal(result.activeTurns, 1)
  assert.equal(result.runningJobs, 1)
  assert.equal(result.runningJobDetails[0].jobId, 'recent-job')
  assert.equal(result.ignoredStaleTurns, 0)
  assert.equal(result.ignoredStaleJobs, 1)
})
