import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  ActivationBackupError,
  createActivationBackup,
  readActivationBackup,
} from '../src/activation-backup.js'

async function createTargetDsh(root) {
  const dshHome = path.join(root, 'target-dsh')
  await mkdir(path.join(dshHome, 'sessions', '--group--', 'session-1'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await mkdir(path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'pkg'), { recursive: true })
  await mkdir(path.join(dshHome, 'lan-migration', 'sync'), { recursive: true })
  await mkdir(path.join(dshHome, 'cache'), { recursive: true })
  await writeFile(path.join(dshHome, 'sessions', '--group--', 'session-1', 'session.v4.jsonl.zstd'), 'session-bytes')
  await writeFile(path.join(dshHome, 'attachments', 'v1', 'objects', 'aa', 'a'.repeat(64)), 'attachment-bytes')
  await writeFile(path.join(dshHome, 'storages', 'workspace.json'), '{"unit":"workspace","tables":{}}')
  await writeFile(path.join(dshHome, 'profiles', 'desktop', 'package.json'), '{"name":"profile"}')
  await writeFile(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'config: keep\n')
  await writeFile(path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'pkg', 'index.js'), 'plugin\n')
  await writeFile(path.join(dshHome, 'profiles', 'desktop', '.credentials.yaml'), 'secret: never-backup\n')
  await writeFile(path.join(dshHome, '.credentials.yaml'), 'secret: never-backup\n')
  await writeFile(path.join(dshHome, 'lan-migration', 'sync', 'state.json'), '{}')
  await writeFile(path.join(dshHome, 'cache', 'cache.bin'), 'cache')
  return dshHome
}

test('activation backup copies replaceable target DSH data and excludes credentials, cookies and old plugin state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-backup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = await createTargetDsh(root)
  const stateDir = path.join(root, 'receiver-state')
  const record = await createActivationBackup({
    stateDir,
    dshHome,
    probe: async () => ({ dshProcessCount: 0, explorerSessionCount: 1 }),
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(record.schema, 'dsh-warm-standby/activation-backup@1')
  assert.equal(record.backupName, 'dsh-2026-01-02T03-04-05-000Z')
  assert.equal(record.summary.sessions.files, 1)
  assert.equal(record.summary.attachments.files, 1)
  assert.equal(record.summary.workspace.files, 1)
  assert.equal(record.summary.profile.files, 3)
  assert.equal(record.summary.totalFiles, 6)
  const backupDir = path.join(stateDir, 'activation-backups', record.backupName)
  assert.equal(await readFile(path.join(backupDir, 'sessions', '--group--', 'session-1', 'session.v4.jsonl.zstd'), 'utf8'), 'session-bytes')
  assert.equal(await readFile(path.join(backupDir, 'storages', 'workspace.json'), 'utf8'), '{"unit":"workspace","tables":{}}')
  assert.equal(await readFile(path.join(backupDir, 'profiles', 'desktop', 'package.json'), 'utf8'), '{"name":"profile"}')
  await assert.rejects(stat(path.join(backupDir, 'profiles', 'desktop', '.credentials.yaml')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(backupDir, '.credentials.yaml')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(backupDir, 'lan-migration')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(backupDir, 'cache')), { code: 'ENOENT' })
  assert.deepEqual(await readActivationBackup(stateDir), record)
  const entries = await readdir(path.join(stateDir, 'activation-backups'))
  assert.deepEqual(entries, [record.backupName])
})

test('activation backup refuses a running target DSH and missing target data', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-backup-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = await createTargetDsh(root)
  const stateDir = path.join(root, 'receiver-state')
  await assert.rejects(
    () => createActivationBackup({
      stateDir,
      dshHome,
      probe: async () => ({ dshProcessCount: 2 }),
    }),
    error => error instanceof ActivationBackupError && error.code === 'target_dsh_running',
  )
  assert.equal((await readdir(path.join(stateDir, 'activation-backups')).catch(() => [])).length, 0)
  await assert.rejects(
    () => createActivationBackup({
      stateDir,
      dshHome: path.join(root, 'missing-dsh'),
      probe: async () => ({ dshProcessCount: 0 }),
    }),
    error => error instanceof ActivationBackupError && error.code === 'target_dsh_home_missing',
  )
})

test('activation backup skips symbolic links and Windows directory junctions', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-backup-links-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = await createTargetDsh(root)
  const linkedTarget = path.join(root, 'linked-plugin')
  await mkdir(linkedTarget, { recursive: true })
  await writeFile(path.join(linkedTarget, 'index.js'), 'linked plugin\n')
  const link = path.join(dshHome, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-lan-migration')
  await mkdir(path.dirname(link), { recursive: true })
  try {
    await symlink(linkedTarget, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error.code)) {
      t.skip(`cannot create directory link on this platform: ${error.code}`)
      return
    }
    throw error
  }
  const stateDir = path.join(root, 'receiver-state')
  const record = await createActivationBackup({
    stateDir,
    dshHome,
    probe: async () => ({ dshProcessCount: 0 }),
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(record.summary.profile.files, 3)
  assert.ok(record.excluded.includes('symlinks-and-junctions'))
  const backupDir = path.join(stateDir, 'activation-backups', record.backupName)
  await assert.rejects(stat(path.join(backupDir, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-lan-migration')), { code: 'ENOENT' })
})
