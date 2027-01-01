import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  cleanupTargetBackups,
  inspectTargetBackups,
} from '../src/backup-inventory.js'
import { createReceiverUiServer } from '../src/receiver-ui-server.js'
import { createOperationTracker } from '../src/operation-progress.js'

async function writeFileAt(file, bytes) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, Buffer.alloc(bytes, 7))
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
}

async function createBackupFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-backups-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  await mkdir(stateDir, { recursive: true })
  const backups = path.join(stateDir, 'activation-backups')
  const apply = path.join(stateDir, 'activation-apply')
  await writeFileAt(path.join(backups, 'dsh-current', 'sessions', 'a.bin'), 100)
  await writeFileAt(path.join(backups, 'dsh-current', 'attachments', 'b.bin'), 200)
  await writeFileAt(path.join(backups, 'dsh-archived', 'sessions', 'a.bin'), 400)
  await writeFileAt(path.join(backups, 'dsh-unused', 'sessions', 'a.bin'), 50)
  await writeFileAt(path.join(backups, 'profile-current', 'file.bin'), 60)
  await writeFileAt(path.join(backups, 'profile-unused', 'file.bin'), 70)
  await writeFileAt(path.join(backups, 'workspace-files', 'wf-current', 'w1', 'file.bin'), 80)
  await writeFileAt(path.join(backups, 'workspace-files', 'wf-archived', 'w1', 'file.bin'), 90)
  await writeFileAt(path.join(backups, 'workspace-files', 'wf-unused', 'w1', 'file.bin'), 30)
  await writeFileAt(path.join(apply, 'apply-current', 'old', 'file.bin'), 500)
  await writeFileAt(path.join(apply, 'apply-unused', 'old', 'file.bin'), 40)
  await writeFileAt(path.join(apply, 'apply-archived', 'old', 'file.bin'), 600)

  await writeJson(path.join(stateDir, 'activation-backup.json'), { backupName: 'dsh-current' })
  await writeJson(path.join(stateDir, 'activation-apply-run.json'), {
    runId: 'apply-current',
    backupName: 'dsh-current',
  })
  await writeJson(path.join(stateDir, 'workspace-files-apply-run.json'), {
    backupName: 'wf-current',
    backupDir: path.join(backups, 'workspace-files', 'wf-current'),
  })
  await writeJson(path.join(stateDir, 'profile-installation.json'), {
    backup: { name: 'profile-current' },
  })

  const archive = path.join(stateDir, 'role-failback', '2027-01-01T00-00-00-000Z-test')
  await writeJson(path.join(archive, 'activation-backup.json'), { backupName: 'dsh-archived' })
  await writeJson(path.join(archive, 'activation-apply-run.json'), {
    runId: 'apply-archived',
    backupName: 'dsh-archived',
  })
  await writeJson(path.join(archive, 'workspace-files-apply-run.json'), { backupName: 'wf-archived' })
  return { root, stateDir, backups, apply, archive }
}

function entryMap(inventory) {
  return new Map(inventory.entries.map(entry => [entry.key, entry]))
}

test('backup inventory lists sizes, timestamps and current/archived/unreferenced references without deleting', async t => {
  const fixture = await createBackupFixture(t)
  const inventory = await inspectTargetBackups(fixture.stateDir)
  assert.equal(inventory.schema, 'dsh-warm-standby/backup-inventory@1')
  const byKey = entryMap(inventory)
  assert.equal(byKey.get('activation-backup:dsh-current').status, 'current')
  assert.equal(byKey.get('activation-backup:dsh-current').deletable, false)
  assert.equal(byKey.get('activation-backup:dsh-current').references.length, 2)
  assert.ok(byKey.get('activation-backup:dsh-current').references.every(ref => ref.source === 'current'))
  assert.equal(byKey.get('activation-backup:dsh-archived').status, 'archived')
  assert.equal(byKey.get('activation-backup:dsh-archived').requiresArchivedAck, true)
  assert.equal(byKey.get('activation-backup:dsh-unused').status, 'unreferenced')
  assert.equal(byKey.get('profile-backup:profile-current').status, 'current')
  assert.equal(byKey.get('profile-backup:profile-unused').status, 'unreferenced')
  assert.equal(byKey.get('workspace-files-backup:wf-current').status, 'current')
  assert.equal(byKey.get('workspace-files-backup:wf-archived').status, 'archived')
  assert.equal(byKey.get('workspace-files-backup:wf-unused').status, 'unreferenced')
  assert.equal(byKey.get('activation-apply-old:apply-current').status, 'current')
  assert.equal(byKey.get('activation-apply-old:apply-archived').status, 'archived')
  assert.equal(byKey.get('activation-apply-old:apply-unused').status, 'unreferenced')

  assert.equal(byKey.get('activation-backup:dsh-current').bytes, 300)
  assert.equal(byKey.get('activation-backup:dsh-current').files, 2)
  const expectedBytes = 300 + 400 + 50 + 60 + 70 + 80 + 90 + 30 + 500 + 40 + 600
  assert.equal(inventory.totals.bytes, expectedBytes)
  assert.equal(inventory.totals.entries, 11)
  assert.equal(inventory.totals.byStatus.current.entries, 4)
  assert.equal(inventory.totals.byStatus.archived.entries, 3)
  assert.equal(inventory.totals.byStatus.unreferenced.entries, 4)
  assert.ok(byKey.get('activation-backup:dsh-current').createdAt)
  assert.ok(byKey.get('workspace-files-backup:wf-unused').createdAt)
  await access(path.join(fixture.backups, 'dsh-current'))
  await access(path.join(fixture.backups, 'dsh-unused'))
})

test('backup cleanup refuses current references and archived references without acknowledgement', async t => {
  const fixture = await createBackupFixture(t)
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'activation-backup', name: 'dsh-current' }],
      confirm: true,
    }),
    error => {
      assert.equal(error.code, 'backup_cleanup_current_reference')
      assert.match(error.message, /仍被当前记录引用/)
      return true
    },
  )
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'activation-backup', name: 'dsh-archived' }],
      confirm: true,
    }),
    error => {
      assert.equal(error.code, 'backup_cleanup_archived_reference')
      assert.match(error.message, /历史归档记录引用/)
      return true
    },
  )
  await access(path.join(fixture.backups, 'dsh-current'))
  await access(path.join(fixture.backups, 'dsh-archived'))
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'activation-backup', name: 'dsh-unused' }],
    }),
    error => error.code === 'backup_cleanup_confirmation_required',
  )
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [],
      confirm: true,
    }),
    error => error.code === 'backup_cleanup_targets_invalid',
  )
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'activation-backup', name: 'not-exist' }],
      confirm: true,
    }),
    error => error.code === 'backup_cleanup_target_unknown',
  )
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'activation-backup', name: '../escape' }],
      confirm: true,
    }),
    error => error.code === 'backup_cleanup_target_invalid',
  )
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      targets: [{ kind: 'unknown-kind', name: 'x' }],
      confirm: true,
    }),
    error => error.code === 'backup_cleanup_kind_invalid',
  )
})

test('backup cleanup deletes selected unreferenced entries and archived entries only with acknowledgement', async t => {
  const fixture = await createBackupFixture(t)
  const result = await cleanupTargetBackups({
    stateDir: fixture.stateDir,
    confirm: true,
    targets: [
      { kind: 'activation-backup', name: 'dsh-unused' },
      { kind: 'workspace-files-backup', name: 'wf-unused' },
      { kind: 'activation-apply-old', name: 'apply-unused' },
    ],
  })
  assert.equal(result.deleted.length, 3)
  assert.equal(result.freedBytes, 50 + 30 + 40)
  assert.equal(result.freedFiles, 3)
  await assert.rejects(() => access(path.join(fixture.backups, 'dsh-unused')))
  await assert.rejects(() => access(path.join(fixture.backups, 'workspace-files', 'wf-unused')))
  await assert.rejects(() => access(path.join(fixture.apply, 'apply-unused')))
  await access(path.join(fixture.backups, 'dsh-current'))
  await access(path.join(fixture.backups, 'dsh-archived'))

  const archived = await cleanupTargetBackups({
    stateDir: fixture.stateDir,
    confirm: true,
    acknowledgeArchived: true,
    targets: [{ kind: 'activation-backup', name: 'dsh-archived' }],
  })
  assert.equal(archived.deleted.length, 1)
  assert.equal(archived.freedBytes, 400)
  assert.equal(archived.archivedReferencesAcknowledged, true)
  await assert.rejects(() => access(path.join(fixture.backups, 'dsh-archived')))
  await assert.rejects(
    () => cleanupTargetBackups({
      stateDir: fixture.stateDir,
      confirm: true,
      acknowledgeArchived: true,
      targets: [{ kind: 'activation-backup', name: 'dsh-archived' }],
    }),
    error => error.code === 'backup_cleanup_target_unknown',
  )
  const after = await inspectTargetBackups(fixture.stateDir)
  assert.equal(after.entries.some(entry => entry.name === 'dsh-current'), true)
  assert.equal(after.entries.some(entry => entry.name === 'dsh-unused'), false)
})

test('target backup API lists inventory and deletes only explicitly confirmed unreferenced backups', async t => {
  const fixture = await createBackupFixture(t)
  const progress = createOperationTracker()
  const server = createReceiverUiServer({ stateDir: fixture.stateDir, linkPort: 43170, progress })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const listed = await fetch(`${baseUrl}/api/target/backups`)
  assert.equal(listed.status, 200)
  const inventory = await listed.json()
  assert.equal(inventory.ok, true)
  assert.equal(inventory.totals.entries, 11)

  const noConfirm = await fetch(`${baseUrl}/api/target/backups/cleanup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      targets: [{ kind: 'activation-backup', name: 'dsh-unused' }],
    }),
  })
  assert.equal(noConfirm.status, 400)
  assert.equal((await noConfirm.json()).error, 'backup_cleanup_confirmation_required')
  await access(path.join(fixture.backups, 'dsh-unused'))

  const current = await fetch(`${baseUrl}/api/target/backups/cleanup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      confirm: true,
      targets: [{ kind: 'activation-backup', name: 'dsh-current' }],
    }),
  })
  assert.equal(current.status, 409)
  assert.equal((await current.json()).error, 'backup_cleanup_current_reference')
  await access(path.join(fixture.backups, 'dsh-current'))

  const archivedNoAck = await fetch(`${baseUrl}/api/target/backups/cleanup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      confirm: true,
      targets: [{ kind: 'activation-backup', name: 'dsh-archived' }],
    }),
  })
  assert.equal(archivedNoAck.status, 409)
  assert.equal((await archivedNoAck.json()).error, 'backup_cleanup_archived_reference')
  await access(path.join(fixture.backups, 'dsh-archived'))

  const deleted = await fetch(`${baseUrl}/api/target/backups/cleanup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      confirm: true,
      targets: [{ kind: 'activation-backup', name: 'dsh-unused' }],
    }),
  })
  assert.equal(deleted.status, 200)
  const result = await deleted.json()
  assert.equal(result.ok, true)
  assert.equal(result.freedBytes, 50)
  const progressPayload = await (await fetch(`${baseUrl}/api/target/progress`)).json()
  const cleanup = progressPayload.operations.find(item => item.key === 'target-backup-cleanup')
  assert.equal(cleanup.state, 'completed')
  assert.equal(cleanup.result.deleted, 1)
  assert.equal(cleanup.result.freedBytes, 50)
  await assert.rejects(() => access(path.join(fixture.backups, 'dsh-unused')))
  const after = await (await fetch(`${baseUrl}/api/target/backups`)).json()
  assert.equal(after.entries.some(entry => entry.name === 'dsh-unused'), false)
  assert.equal(after.entries.some(entry => entry.name === 'dsh-current'), true)
})
