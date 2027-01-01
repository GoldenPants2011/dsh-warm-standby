import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { senderRelationship } from './helpers/relationship-fixture.mjs'
import { installStagedProfile, readProfileInstallation, ProfileInstallError } from '../src/profile-install.js'
import {
  ProfileStagingStore,
  readProfileStagingState,
  syncProfileToTarget,
} from '../src/profile-sync.js'

async function createSourceProfile(root) {
  const profileDir = path.join(root, 'source-profile', 'desktop')
  await mkdir(path.join(profileDir, 'node_modules', '@test', 'a'), { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules', '@test', 'extra'), { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules', 'dsh-lan-migration'), { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-source',
    dsh: { profile: { bundles: ['@test/a', 'dsh-lan-migration'] } },
    dependencies: {
      '@test/a': '1.0.0',
      '@test/extra': '2.0.0',
      'dsh-lan-migration': 'link:D:/old/plugin',
    },
  }, null, 2))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'a', 'package.json'), JSON.stringify({ name: '@test/a', version: '1.0.0' }))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'a', 'index.js'), 'export const a = 1\n')
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'extra', 'package.json'), JSON.stringify({ name: '@test/extra', version: '2.0.0' }))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'extra', 'index.js'), 'export const extra = 2\n')
  await writeFile(path.join(profileDir, 'node_modules', 'dsh-lan-migration', 'index.js'), 'old\n')
  return profileDir
}

function fakeClient(store, relationship) {
  return {
    chunkBytes: 7,
    async profileBegin(payload) {
      return store.begin({ ...payload, relationship })
    },
    async sendProfileChunk({ syncId, relativePath, offset, data }) {
      const header = Buffer.from(JSON.stringify({ protocol: 1, syncId, relativePath, offset }), 'utf8')
      const packet = Buffer.allocUnsafe(4 + header.length + data.length)
      packet.writeUInt32BE(header.length, 0)
      header.copy(packet, 4)
      data.copy(packet, 4 + header.length)
      return store.writeChunkPacket(packet)
    },
    async profileFinish(syncId) {
      return store.finish({ syncId })
    },
  }
}

async function stageAndCreateTarget(root) {
  const profileDir = await createSourceProfile(root)
  const stateDir = path.join(root, 'receiver-state')
  const store = new ProfileStagingStore({ stateDir })
  const relationship = senderRelationship()
  const staged = await syncProfileToTarget({ profileDir, client: fakeClient(store, relationship), relationship })
  const dshHome = path.join(root, 'target-dsh')
  const targetProfile = path.join(dshHome, 'profiles', 'desktop')
  await mkdir(path.join(targetProfile, 'node_modules', 'old-plugin'), { recursive: true })
  await writeFile(path.join(targetProfile, 'package.json'), JSON.stringify({
    name: 'target-profile',
    dsh: { profile: { bundles: [] } },
    dependencies: { 'dsh-lan-migration': 'link:C:/old' },
  }, null, 2))
  await writeFile(path.join(targetProfile, 'node_modules', 'old-plugin', 'index.js'), 'old target\n')
  await writeFile(path.join(targetProfile, 'cordis.patch.yml'), 'target-only: keep\n')
  return { stateDir, dshHome, targetProfile, staged }
}

test('installs the staged profile projection into the active target profile with a backup', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-install-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { stateDir, dshHome, targetProfile, staged } = await stageAndCreateTarget(root)
  const record = await installStagedProfile({
    stateDir,
    dshHome,
    probe: async () => ({ dshProcessCount: 0, explorerSessionCount: 1 }),
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(record.schema, 'dsh-warm-standby/profile-installation@1')
  assert.equal(record.bundleId, staged.staged.bundleId)
  assert.equal(record.profileName, 'desktop')
  assert.equal(record.summary.bundles, 1)
  const installedPackage = JSON.parse(await readFile(path.join(targetProfile, 'package.json'), 'utf8'))
  assert.deepEqual(installedPackage.dsh.profile.bundles, ['@test/a'])
  assert.deepEqual(Object.keys(installedPackage.dependencies).sort(), ['@test/a', '@test/extra'])
  assert.equal(await readFile(path.join(targetProfile, 'node_modules', '@test', 'a', 'index.js'), 'utf8'), 'export const a = 1\n')
  await assert.rejects(stat(path.join(targetProfile, 'node_modules', 'dsh-lan-migration')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(targetProfile, 'node_modules', 'old-plugin')), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(targetProfile, 'cordis.patch.yml'), 'utf8'), 'target-only: keep\n')
  const backupRoot = path.join(stateDir, 'activation-backups', record.backup.name)
  const backupPackage = JSON.parse(await readFile(path.join(backupRoot, 'package.json'), 'utf8'))
  assert.equal(backupPackage.dependencies['dsh-lan-migration'], 'link:C:/old')
  assert.equal(await readFile(path.join(backupRoot, 'node_modules', 'old-plugin', 'index.js'), 'utf8'), 'old target\n')
  const backupEntries = await readdir(path.join(stateDir, 'activation-backups'))
  assert.ok(backupEntries.includes(record.backup.name))
  assert.deepEqual(await readProfileInstallation(stateDir), record)
})

test('refuses installation while target DSH runs and when no profile is staged', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-install-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { stateDir, dshHome, targetProfile } = await stageAndCreateTarget(root)
  const before = await readFile(path.join(targetProfile, 'package.json'), 'utf8')
  await assert.rejects(
    () => installStagedProfile({
      stateDir,
      dshHome,
      probe: async () => ({ dshProcessCount: 2, explorerSessionCount: 1 }),
    }),
    error => error instanceof ProfileInstallError && error.code === 'target_dsh_running',
  )
  assert.equal(await readFile(path.join(targetProfile, 'package.json'), 'utf8'), before)
  assert.equal((await readdir(path.join(stateDir, 'activation-backups')).catch(() => [])).length, 0)

  const emptyRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-install-empty-'))
  t.after(() => rm(emptyRoot, { recursive: true, force: true }))
  await assert.rejects(
    () => installStagedProfile({
      stateDir: path.join(emptyRoot, 'receiver-state'),
      dshHome,
      probe: async () => ({ dshProcessCount: 0 }),
    }),
    error => error instanceof ProfileInstallError && error.code === 'profile_staged_missing',
  )
})
