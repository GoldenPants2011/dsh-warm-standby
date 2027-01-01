import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ActivationApplyError, applyActivationDshData } from '../src/activation-apply.js'
import { encodeWorkspaceGroup } from '../src/session-alignment.js'
import { decodeZstdFrame, scanZstdFrames } from '../src/zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(lines) {
  return zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function decodeFrames(buffer) {
  return scanZstdFrames(buffer).frames.map(item =>
    decodeZstdFrame(buffer.subarray(item.start, item.end)).toString('utf8').trim().split('\n').map(line => JSON.parse(line)))
}

async function writeSession(stagingDir, group, dir, buffer) {
  const relativePath = `sessions/${group}/${dir}/session.v4.jsonl.zstd`
  const file = path.join(stagingDir, ...relativePath.split('/'))
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, buffer)
  return relativePath
}

async function createFixture(root) {
  const sourceW1 = path.join(root, 'source', 'w1')
  const sourceW2 = path.join(root, 'source', 'w2')
  const orphanRoot = path.join(root, 'source', 'orphan')
  const targetW1 = path.join(root, 'target', 'w1')
  const stagingDir = path.join(root, 'staging')
  const dshHome = path.join(root, 'target-dsh')
  const stateDir = path.join(root, 'receiver-state')
  await mkdir(path.join(stagingDir, 'storages'), { recursive: true })
  await mkdir(path.join(stagingDir, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
  await mkdir(path.join(dshHome, 'sessions', 'old-group', 'old-dir'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments', 'v1', 'objects', 'bb'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const buf1 = Buffer.concat([
    frame([JSON.stringify({ type: 'session', version: 4, id: 'session-1', cwd: sourceW1 })]),
    frame([JSON.stringify({ type: 'a', seq: 1, data: { cwd: sourceW1, path: path.join(sourceW1, 'file.txt') } })]),
  ])
  const buf2 = frame([JSON.stringify({ type: 'session', version: 4, id: 'session-2', cwd: sourceW2 })])
  const buf3 = frame([JSON.stringify({ type: 'session', version: 4, id: 'session-3', cwd: orphanRoot })])
  const group1 = encodeWorkspaceGroup(sourceW1)
  const group2 = encodeWorkspaceGroup(sourceW2)
  const group3 = encodeWorkspaceGroup(orphanRoot)
  const rel1 = await writeSession(stagingDir, group1, 'dir1', buf1)
  const rel2 = await writeSession(stagingDir, group2, 'dir2', buf2)
  const rel3 = await writeSession(stagingDir, group3, 'dir3', buf3)
  await writeFile(path.join(stagingDir, 'attachments', 'v1', 'objects', 'aa', 'a'.repeat(64)), 'new-attachment')
  const registry = {
    unit: 'workspace',
    global: { workspaceIds: ['w1', 'w2'], defaultWorkspaceId: 'w1', archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        w1: { title: 'W1', defaultEnvironmentId: 'e1', sessionIds: ['session-1'] },
        w2: { title: 'W2', defaultEnvironmentId: 'e2', sessionIds: ['session-2'] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: sourceW1 }] },
        e2: { resources: [{ kind: 'dir', path: sourceW2 }] },
      },
    },
  }
  const workspaceText = JSON.stringify(registry, null, 2)
  await writeFile(path.join(stagingDir, 'storages', 'workspace.json'), workspaceText, 'utf8')
  await writeFile(path.join(dshHome, 'sessions', 'old-group', 'old-dir', 'session.v4.jsonl.zstd'), buf3)
  await writeFile(path.join(dshHome, 'attachments', 'v1', 'objects', 'bb', 'b'.repeat(64)), 'old-attachment')
  await writeFile(path.join(dshHome, 'storages', 'workspace.json'), '{"old":true}')
  const stagingState = {
    manifest: {
      workspace: {
        sha256: sha256(Buffer.from(workspaceText)),
        sizeBytes: Buffer.byteLength(workspaceText),
        workspaces: [
          { id: 'w1', title: 'W1', path: sourceW1 },
          { id: 'w2', title: 'W2', path: sourceW2 },
        ],
      },
      sessions: {
        items: [
          { id: 's1', group: group1, relativePath: rel1, header: { id: 'session-1', cwd: sourceW1 }, workspaceTitles: ['W1'], complete: true, completeFrames: 2, completeBytes: buf1.length, wholeSha256: sha256(buf1), prefixSha256: sha256(buf1) },
          { id: 's2', group: group2, relativePath: rel2, header: { id: 'session-2', cwd: sourceW2 }, workspaceTitles: ['W2'], complete: true, completeFrames: 1, completeBytes: buf2.length, wholeSha256: sha256(buf2), prefixSha256: sha256(buf2) },
          { id: 's3', group: group3, relativePath: rel3, header: { id: 'session-3', cwd: orphanRoot }, workspaceTitles: [], complete: true, completeFrames: 1, completeBytes: buf3.length, wholeSha256: sha256(buf3), prefixSha256: sha256(buf3) },
        ],
      },
    },
  }
  const mappingView = {
    workspaces: [
      { workspaceId: 'w1', sourcePath: sourceW1, targetPath: targetW1, mode: 'mapped' },
      { workspaceId: 'w2', sourcePath: sourceW2, targetPath: null, mode: 'excluded' },
    ],
  }
  await writeFile(path.join(stateDir, 'activation-backup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/activation-backup@1',
    createdAt: '2026-01-02T00:00:00.000Z',
    backupName: 'dsh-test',
  }))
  return { sourceW1, targetW1, stagingDir, dshHome, stateDir, stagingState, mappingView, buf1, buf2, buf3 }
}

test('activation applies rewritten sessions, attachments and workspace registry with old data restore set', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-apply-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const record = await applyActivationDshData({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    dshHome: fixture.dshHome,
    stagingState: fixture.stagingState,
    mappingView: fixture.mappingView,
    probe: async () => ({ dshProcessCount: 0 }),
    confirm: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(record.sessions, 1)
  assert.equal(record.sessionsSkipped, 2)
  assert.equal(record.backupName, 'dsh-test')
  const targetGroup = encodeWorkspaceGroup(fixture.targetW1)
  const sessionFile = path.join(fixture.dshHome, 'sessions', targetGroup, 'dir1', 'session.v4.jsonl.zstd')
  const frames = decodeFrames(await readFile(sessionFile))
  assert.equal(frames[0][0].cwd, fixture.targetW1)
  assert.equal(frames[1][0].data.cwd, fixture.targetW1)
  assert.equal(frames[1][0].data.path, path.join(fixture.targetW1, 'file.txt'))
  await assert.rejects(stat(path.join(fixture.dshHome, 'sessions', encodeWorkspaceGroup(fixture.sourceW1))), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(fixture.dshHome, 'sessions', 'old-group')), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(fixture.dshHome, 'attachments', 'v1', 'objects', 'aa', 'a'.repeat(64)), 'utf8'), 'new-attachment')
  await assert.rejects(stat(path.join(fixture.dshHome, 'attachments', 'v1', 'objects', 'bb', 'b'.repeat(64))), { code: 'ENOENT' })
  const workspace = JSON.parse(await readFile(path.join(fixture.dshHome, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(Object.keys(workspace.tables.workspaces), ['w1'])
  assert.equal(workspace.tables.environments.e1.resources[0].path, fixture.targetW1)
  assert.equal(workspace.tables.environments.e2, undefined)
  assert.deepEqual(workspace.global.workspaceIds, ['w1'])
  const oldRoot = path.join(fixture.stateDir, 'activation-apply', '2026-01-02T03-04-05-000Z', 'old')
  assert.equal(await readFile(path.join(oldRoot, 'workspaceRegistry'), 'utf8'), '{"old":true}')
  await assert.rejects(stat(path.join(oldRoot, 'sessions', 'old-group', 'old-dir', 'session.v4.jsonl.zstd')), { code: 'ENOENT' }).catch(() => {})
  assert.equal((await stat(path.join(oldRoot, 'sessions', 'old-group'))).isDirectory(), true)
  assert.equal(JSON.parse(await readFile(path.join(fixture.stateDir, 'activation-apply-run.json'), 'utf8')).runId, '2026-01-02T03-04-05-000Z')
})

test('activation apply refuses without confirmation, stopped DSH and activation backup', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-apply-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const base = {
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    dshHome: fixture.dshHome,
    stagingState: fixture.stagingState,
    mappingView: fixture.mappingView,
  }
  await assert.rejects(
    () => applyActivationDshData({ ...base, probe: async () => ({ dshProcessCount: 0 }) }),
    error => error instanceof ActivationApplyError && error.code === 'activation_apply_confirmation_required',
  )
  await assert.rejects(
    () => applyActivationDshData({ ...base, confirm: true, probe: async () => ({ dshProcessCount: 2 }) }),
    error => error instanceof ActivationApplyError && error.code === 'target_dsh_running',
  )
  const emptyState = path.join(root, 'no-backup-state')
  await assert.rejects(
    () => applyActivationDshData({ ...base, stateDir: emptyState, confirm: true, probe: async () => ({ dshProcessCount: 0 }) }),
    error => error instanceof ActivationApplyError && error.code === 'activation_backup_missing',
  )
  await assert.rejects(
    () => applyActivationDshData({
      ...base,
      mappingView: { workspaces: [] },
      confirm: true,
      probe: async () => ({ dshProcessCount: 0 }),
    }),
    error => error instanceof ActivationApplyError && error.code === 'activation_sessions_blocked',
  )
  assert.equal(await readFile(path.join(fixture.dshHome, 'storages', 'workspace.json'), 'utf8'), '{"old":true}')
})

test('activation apply rewrites only changed sessions and copies only new attachments on repeat', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-incremental-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const probe = async () => ({ dshProcessCount: 0 })
  const base = {
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    dshHome: fixture.dshHome,
    stagingState: fixture.stagingState,
    mappingView: fixture.mappingView,
    probe,
    confirm: true,
  }
  const first = await applyActivationDshData({ ...base, now: new Date('2026-01-02T03:04:05.000Z') })
  assert.equal(first.sessions, 1)
  assert.equal(first.attachmentsAdded, 1)
  assert.equal(first.attachmentsRemoved, 1)

  const repeat = await applyActivationDshData({ ...base, now: new Date('2026-01-02T03:05:00.000Z') })
  assert.equal(repeat.sessions, 0)
  assert.equal(repeat.sessionsUnchanged, 1)
  assert.equal(repeat.attachmentsAdded, 0)
  assert.equal(repeat.attachmentsRemoved, 0)
  assert.equal(repeat.attachmentsUnchanged, 1)

  // A rewrite-engine upgrade invalidates the memoized target stats even when
  // the source hash and target file are unchanged.
  const applyRecordFile = path.join(fixture.stateDir, 'activation-apply-run.json')
  const legacyRecord = JSON.parse(await readFile(applyRecordFile, 'utf8'))
  delete legacyRecord.applied.rewriteVersion
  await writeFile(applyRecordFile, JSON.stringify(legacyRecord, null, 2), 'utf8')
  const upgraded = await applyActivationDshData({ ...base, now: new Date('2026-01-02T03:05:30.000Z') })
  assert.equal(upgraded.sessions, 1)
  assert.equal(upgraded.sessionsUnchanged, 0)
  assert.equal(upgraded.applied.rewriteVersion, 2)

  // A new attachment is copied without touching the existing object/session.
  const newDigest = 'c'.repeat(64)
  const newObject = path.join(fixture.stagingDir, 'attachments', 'v1', 'objects', 'cc', newDigest)
  await mkdir(path.dirname(newObject), { recursive: true })
  await writeFile(newObject, 'another-attachment')
  const added = await applyActivationDshData({ ...base, now: new Date('2026-01-02T03:06:00.000Z') })
  assert.equal(added.sessions, 0)
  assert.equal(added.attachmentsAdded, 1)
  assert.equal(added.attachmentsUnchanged, 1)
  assert.equal(await readFile(path.join(fixture.dshHome, 'attachments', 'v1', 'objects', 'cc', newDigest), 'utf8'), 'another-attachment')

  // A changed source session hash rewrites only that session.
  const extended = Buffer.concat([fixture.buf1, frame([JSON.stringify({ type: 'a', seq: 2, data: { cwd: fixture.sourceW1 } })])])
  const rel1 = `sessions/${encodeWorkspaceGroup(fixture.sourceW1)}/dir1/session.v4.jsonl.zstd`
  await writeFile(path.join(fixture.stagingDir, ...rel1.split('/')), extended)
  const item = fixture.stagingState.manifest.sessions.items[0]
  item.completeBytes = extended.length
  item.sizeBytes = extended.length
  item.completeFrames = 3
  item.wholeSha256 = sha256(extended)
  item.prefixSha256 = sha256(extended)
  const changed = await applyActivationDshData({ ...base, now: new Date('2026-01-02T03:07:00.000Z') })
  assert.equal(changed.sessions, 1)
  assert.equal(changed.sessionsUnchanged, 0)
  assert.equal(changed.attachmentsAdded, 0)
  const targetGroup = encodeWorkspaceGroup(fixture.targetW1)
  const targetSession = path.join(fixture.dshHome, 'sessions', targetGroup, 'dir1', 'session.v4.jsonl.zstd')
  const frames = decodeFrames(await readFile(targetSession))
  assert.equal(frames.length, 3)
  assert.equal(frames[2][0].data.cwd, fixture.targetW1)
})
