import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  backfillSessionProjectionCaches,
  buildSessionProjectionCacheDocument,
  DSH_SESSION_LIST_METADATA_STATE_VERSION,
  DSH_SESSION_PROJECTION_CACHE_VERSION,
  DSH_SESSION_TITLE_STATE_VERSION,
  hasSessionProjectionCache,
  SessionProjectionError,
  sessionProjectionCacheFile,
  summarizeSessionBuffer,
  writeSessionProjectionCacheDocument,
} from '../src/session-projections.js'

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function sessionBuffer(header, events) {
  return Buffer.concat([
    frame({ type: 'session', ...header }),
    ...events.map(event => frame(event)),
  ])
}

async function cacheDirectory(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-session-projections-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, dshHome: path.join(root, 'dsh-home') }
}

test('folds session title and list metadata into the DSH projection cache identity', () => {
  const header = {
    version: 4,
    id: 'session-proj-1',
    createdAt: 1000,
    cwd: 'D:\\target\\workspace',
    isSeeded: false,
  }
  const buffer = sessionBuffer(header, [
    { type: 'user/message', seq: 0, time: 2000, data: { source: { kind: 'user' } } },
    { type: 'turn/start', seq: 1 },
    { type: 'session/title', seq: 2, time: 2500, data: { title: '恢复后的会话标题' } },
  ])
  const folded = summarizeSessionBuffer(buffer, { expectedId: header.id })
  assert.equal(folded.state.title, '恢复后的会话标题')
  assert.equal(folded.state.blank, false)
  assert.equal(folded.state.lastPromptAt, 2000)
  assert.equal(folded.state.lastSeq, 2)
  assert.equal(folded.state.inheritedEventCount, 0)
  const document = buildSessionProjectionCacheDocument(folded)
  assert.equal(document.version, DSH_SESSION_PROJECTION_CACHE_VERSION)
  assert.deepEqual(document.record.identity, {
    formatVersion: 4,
    createdAt: 1000,
    cwd: 'D:\\target\\workspace',
    isSeeded: false,
    inheritedEventCount: 0,
  })
  assert.deepEqual(document.record.rows.title, {
    ver: DSH_SESSION_TITLE_STATE_VERSION,
    seq: 2,
    val: '恢复后的会话标题',
  })
  assert.deepEqual(document.record.rows.sessionListMetadata, {
    ver: DSH_SESSION_LIST_METADATA_STATE_VERSION,
    seq: 2,
    val: { blank: false, lastPromptAt: 2000 },
  })
})

test('keeps a blank session blank and preserves the inherited cut from the seed marker', () => {
  const blank = summarizeSessionBuffer(sessionBuffer({
    version: 4,
    id: 'session-blank',
    createdAt: 10,
    cwd: 'D:\\target\\blank',
    isSeeded: false,
  }, []))
  const blankDocument = buildSessionProjectionCacheDocument(blank)
  assert.equal(blank.state.blank, true)
  assert.equal(blank.state.lastSeq, -1)
  assert.equal(blankDocument.record.rows.title.val, null)
  assert.deepEqual(blankDocument.record.rows.sessionListMetadata.val, { blank: true, lastPromptAt: null })

  const seeded = summarizeSessionBuffer(sessionBuffer({
    version: 4,
    id: 'session-seeded',
    createdAt: 20,
    cwd: 'D:\\target\\seeded',
    isSeeded: true,
  }, [
    { type: 'session/end-seed', seq: 0, data: { inherited: false } },
    { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user' } } },
    { type: 'session/end-seed', seq: 2, data: { inherited: true } },
    { type: 'session/title', seq: 3, data: { title: '分叉标题' } },
  ]))
  assert.equal(seeded.state.inheritedEventCount, 2)
  assert.equal(seeded.state.title, '分叉标题')
  assert.equal(buildSessionProjectionCacheDocument(seeded).record.identity.inheritedEventCount, 2)

  assert.throws(
    () => summarizeSessionBuffer(sessionBuffer({
      version: 4,
      id: 'session-seeded-bad',
      createdAt: 30,
      cwd: 'D:\\target\\seeded',
      isSeeded: true,
    }, [{ type: 'user/message', seq: 0, time: 5, data: { source: { kind: 'user' } } }])),
    error => error instanceof SessionProjectionError && error.code === 'session_projection_seed_marker_missing',
  )
})

test('backfills only missing projection cache records and never overwrites existing rows', async t => {
  const { dshHome } = await cacheDirectory(t)
  const sessionsRoot = path.join(dshHome, 'sessions', '--target-group--')
  const first = {
    id: 'session-backfill-1',
    version: 4,
    createdAt: 100,
    cwd: 'D:\\target\\one',
    isSeeded: false,
  }
  const second = {
    id: 'session-backfill-2',
    version: 4,
    createdAt: 200,
    cwd: 'D:\\target\\two',
    isSeeded: false,
  }
  const firstFile = path.join(sessionsRoot, first.id, 'session.v4.jsonl.zstd')
  const secondFile = path.join(sessionsRoot, second.id, 'session.v4.jsonl.zstd')
  await mkdir(path.dirname(firstFile), { recursive: true })
  await mkdir(path.dirname(secondFile), { recursive: true })
  await writeFile(firstFile, sessionBuffer(first, [
    { type: 'turn/start', seq: 0 },
    { type: 'session/title', seq: 1, data: { title: '第一条标题' } },
  ]))
  await writeFile(secondFile, sessionBuffer(second, [
    { type: 'user/message', seq: 0, time: 3000, data: { source: { kind: 'user' } } },
    { type: 'turn/start', seq: 1 },
    { type: 'session/title', seq: 2, data: { title: '第二条标题' } },
  ]))

  const cacheFile = sessionProjectionCacheFile(dshHome, first.id)
  await mkdir(path.dirname(cacheFile), { recursive: true })
  const sentinel = {
    version: DSH_SESSION_PROJECTION_CACHE_VERSION,
    record: {
      identity: { formatVersion: 4, createdAt: 100, cwd: 'D:\\target\\one', isSeeded: false, inheritedEventCount: 0 },
      rows: { title: { ver: 1, seq: 1, val: '不要覆盖' } },
    },
  }
  await writeFile(cacheFile, `${JSON.stringify(sentinel)}\n`, 'utf8')

  const firstRun = await backfillSessionProjectionCaches({ dshHome })
  assert.equal(firstRun.scanned, 2)
  assert.equal(firstRun.written, 1)
  assert.equal(firstRun.skippedExisting, 1)
  assert.equal(firstRun.errors.length, 0)
  assert.equal((JSON.parse(await readFile(cacheFile, 'utf8'))).record.rows.title.val, '不要覆盖')
  assert.equal(await hasSessionProjectionCache({ dshHome, sessionId: second.id }), true)
  const secondDoc = JSON.parse(await readFile(sessionProjectionCacheFile(dshHome, second.id), 'utf8'))
  assert.equal(secondDoc.version, 7)
  assert.equal(secondDoc.record.rows.title.val, '第二条标题')
  assert.equal(secondDoc.record.rows.sessionListMetadata.val.blank, false)

  const secondRun = await backfillSessionProjectionCaches({ dshHome })
  assert.equal(secondRun.written, 0)
  assert.equal(secondRun.skippedExisting, 2)
})

test('writes one derived cache document atomically at the expected DSH path', async t => {
  const { dshHome } = await cacheDirectory(t)
  const header = { id: 'session-write-1', version: 4, createdAt: 42, cwd: 'D:\\target', isSeeded: false }
  const document = buildSessionProjectionCacheDocument(summarizeSessionBuffer(
    sessionBuffer(header, [{ type: 'session/title', seq: 0, data: { title: '写入测试' } }]),
    { expectedId: header.id },
  ))
  const destination = await writeSessionProjectionCacheDocument({ dshHome, sessionId: header.id, document })
  assert.equal(destination, sessionProjectionCacheFile(dshHome, header.id))
  assert.equal((await readFile(destination, 'utf8')).trim().startsWith('{"version":7'), true)
})
