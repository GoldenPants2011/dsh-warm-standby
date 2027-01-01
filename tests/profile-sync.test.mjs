import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LinkClient } from '../src/link-client.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { createOperationTracker } from '../src/operation-progress.js'
import {
  buildProfileSyncInventory,
  compareStagedProfile,
  ProfileStagingStore,
  ProfileSyncError,
  readProfileStagingState,
  syncProfileToTarget,
} from '../src/profile-sync.js'
import { prepareRelationshipPair, senderRelationship } from './helpers/relationship-fixture.mjs'

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function createProfileFixture(root) {
  const profileDir = path.join(root, 'profile')
  await mkdir(path.join(profileDir, 'node_modules', '@test', 'a'), { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules', '@test', 'extra'), { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules', 'dsh-lan-migration'), { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules', '.bin'), { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dsh: { profile: { bundles: ['@test/a', 'dsh-lan-migration'] } },
    dependencies: {
      '@test/a': '1.0.0',
      '@test/extra': '2.0.0',
      'dsh-lan-migration': 'link:D:/old/plugin',
    },
  }, null, 2))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'a', 'package.json'), JSON.stringify({
    name: '@test/a', version: '1.0.0', main: 'index.js',
  }))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'a', 'index.js'), 'export const a = 1\n')
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'extra', 'package.json'), JSON.stringify({
    name: '@test/extra', version: '2.0.0', main: 'index.js',
  }))
  await writeFile(path.join(profileDir, 'node_modules', '@test', 'extra', 'index.js'), 'export const extra = 2\n')
  await writeFile(path.join(profileDir, 'node_modules', 'dsh-lan-migration', 'package.json'), JSON.stringify({
    name: 'dsh-lan-migration', version: '0.16.22',
  }))
  await writeFile(path.join(profileDir, 'node_modules', 'dsh-lan-migration', 'index.js'), 'old plugin\n')
  await writeFile(path.join(profileDir, 'node_modules', '.bin', 'tool.cmd'), '@echo off\n')
  await writeFile(path.join(profileDir, 'node_modules', '.modules.yaml'), 'local: true\n')
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), 'config: never-synced\n')
  await writeFile(path.join(profileDir, '.credentials.yaml'), 'secret: never-synced\n')
  return profileDir
}

test('profile inventory projects package.json and excludes old plugin, config, credentials and local metadata', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = await createProfileFixture(root)
  const { inventory, entries } = await buildProfileSyncInventory({ profileDir })

  assert.deepEqual(inventory.bundles.map(item => item.name), ['@test/a'])
  assert.equal(inventory.bundles[0].installedVersion, '1.0.0')
  assert.deepEqual(inventory.extraDependencies.map(item => item.name), ['@test/extra'])
  assert.equal(inventory.extraDependencies[0].installedVersion, '2.0.0')
  assert.deepEqual(inventory.excludedBundles, ['dsh-lan-migration'])
  assert.equal(inventory.configIncluded, false)
  assert.ok(inventory.excludedCategories.includes('cordis-config-files'))
  assert.ok(inventory.excludedCategories.includes('credentials-and-login-state'))

  const packageEntry = entries.find(entry => entry.relativePath === 'package.json')
  const projected = JSON.parse(packageEntry.content.toString('utf8'))
  assert.deepEqual(projected.dsh.profile.bundles, ['@test/a'])
  assert.deepEqual(Object.keys(projected.dependencies).sort(), ['@test/a', '@test/extra'])
  assert.equal(JSON.stringify(projected).includes('dsh-lan-migration'), false)
  assert.equal(JSON.stringify(inventory).includes('never-synced'), false)

  const paths = inventory.files.map(item => item.relativePath)
  assert.ok(paths.includes('package.json'))
  assert.ok(paths.includes('node_modules/@test/a/index.js'))
  assert.ok(paths.includes('node_modules/@test/extra/index.js'))
  assert.equal(paths.some(item => item.includes('dsh-lan-migration')), false)
  assert.equal(paths.some(item => item.startsWith('node_modules/.bin/')), false)
  assert.equal(paths.includes('node_modules/.modules.yaml'), false)
  assert.equal(paths.some(item => item.startsWith('cordis')), false)

  for (const entry of entries.slice(0, 4)) {
    const data = entry.content ?? await readFile(entry.sourcePath)
    assert.equal(data.length, entry.sizeBytes)
    assert.equal(sha256(data), entry.sha256)
  }
})

test('profile inventory rejects local link dependencies outside the excluded plugin list', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-sync-local-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = await createProfileFixture(root)
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    dsh: { profile: { bundles: [] } },
    dependencies: { 'unexpected-local': 'link:D:/somewhere/plugin' },
  }, null, 2))
  await assert.rejects(
    () => buildProfileSyncInventory({ profileDir }),
    error => error instanceof ProfileSyncError && error.code === 'profile_local_dependency_unsupported',
  )
})

function chunkPacket({ syncId, relativePath, offset, data }) {
  const header = Buffer.from(JSON.stringify({ protocol: 1, syncId, relativePath, offset }), 'utf8')
  const packet = Buffer.allocUnsafe(4 + header.length + data.length)
  packet.writeUInt32BE(header.length, 0)
  header.copy(packet, 4)
  data.copy(packet, 4 + header.length)
  return packet
}

test('profile staging transfers chunks, verifies hashes and commits a separate staged profile', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = await createProfileFixture(root)
  const stateDir = path.join(root, 'receiver-state')
  const store = new ProfileStagingStore({ stateDir })
  const relationship = senderRelationship()
  const client = {
    chunkBytes: 7,
    async profileBegin(payload) {
      return store.begin({ ...payload, relationship })
    },
    async sendProfileChunk({ syncId, relativePath, offset, data }) {
      return store.writeChunkPacket(chunkPacket({ syncId, relativePath, offset, data }))
    },
    async profileFinish(syncId) {
      return store.finish({ syncId })
    },
  }

  const first = await syncProfileToTarget({ profileDir, client })
  assert.equal(first.synced, true)
  assert.equal(first.staged.schema, 'dsh-warm-standby/profile-staging@1')
  assert.ok(first.bytes > 0)
  assert.ok(first.chunks > 1)

  const state = await readProfileStagingState(stateDir)
  assert.equal(state.bundleId, first.staged.bundleId)
  assert.deepEqual(state.profile.bundles.map(item => item.name), ['@test/a'])
  assert.deepEqual(state.profile.extraDependencies.map(item => item.name), ['@test/extra'])
  assert.deepEqual(state.profile.excludedBundles, ['dsh-lan-migration'])
  assert.equal(state.configIncluded, false)
  const stagedRoot = path.join(stateDir, 'profile-staging', 'bundles', state.bundleId)
  const stagedPackage = JSON.parse(await readFile(path.join(stagedRoot, 'package.json'), 'utf8'))
  assert.deepEqual(stagedPackage.dsh.profile.bundles, ['@test/a'])
  assert.deepEqual(Object.keys(stagedPackage.dependencies).sort(), ['@test/a', '@test/extra'])
  assert.equal(await readFile(path.join(stagedRoot, 'node_modules', '@test', 'a', 'index.js'), 'utf8'), 'export const a = 1\n')
  await assert.rejects(stat(path.join(stagedRoot, 'node_modules', 'dsh-lan-migration')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(stagedRoot, 'cordis.patch.yml')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(stagedRoot, '.credentials.yaml')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(stateDir, 'profile-staging', 'uploads', first.syncId)), { code: 'ENOENT' })

  const second = await syncProfileToTarget({ profileDir, client })
  const bundles = await readdir(path.join(stateDir, 'profile-staging', 'bundles'))
  assert.equal(bundles.length, 2)
  assert.equal(second.staged.profile.bundles.length, 1)
  assert.equal((await readProfileStagingState(stateDir)).bundleId, second.staged.bundleId)
  for (let index = 0; index < 5; index += 1) {
    const next = await syncProfileToTarget({ profileDir, client })
    const current = next.staged.bundleId
    // The active staging state must always reference a bundle that still exists;
    // pruning may only remove the older extra bundle, never the current one.
    assert.equal(await readFile(path.join(stateDir, 'profile-staging', 'bundles', current, '.profile-inventory.json'), 'utf8').then(text => Boolean(text)), true)
    assert.equal((await readdir(path.join(stateDir, 'profile-staging', 'bundles'))).length, 2)
    assert.equal((await readProfileStagingState(stateDir)).bundleId, current)
  }
})

test('profile staging rejects path traversal, excluded plugins and mismatched package.json', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = await createProfileFixture(root)
  const { inventory } = await buildProfileSyncInventory({ profileDir })
  const stateDir = path.join(root, 'receiver-state')
  const store = new ProfileStagingStore({ stateDir })
  const relationship = senderRelationship()
  await assert.rejects(
    () => store.begin({
      syncId: 'sync-traversal-1',
      relationship,
      inventory: {
        ...inventory,
        files: [{ relativePath: '../escape.txt', sizeBytes: 1, sha256: 'a'.repeat(64) }],
      },
    }),
    error => error instanceof ProfileSyncError && error.code === 'profile_staging_invalid_path',
  )
  await assert.rejects(
    () => store.begin({
      syncId: 'sync-excluded-1',
      relationship,
      inventory: {
        ...inventory,
        bundles: [...inventory.bundles, { name: 'dsh-lan-migration', installedVersion: '1.0.0' }],
      },
    }),
    error => error instanceof ProfileSyncError && error.code === 'profile_staging_excluded_plugin',
  )

  const syncId = 'sync-tamper-1'
  await store.begin({ syncId, relationship, inventory })
  await assert.rejects(
    () => store.finish({ syncId }),
    error => error instanceof ProfileSyncError && error.code === 'profile_staging_size_mismatch',
  )
})

test('staged profile comparison ignores the old migration plugin and reports differences', () => {
  const sourceProfile = {
    bundles: [
      { name: '@test/a', installedVersion: '1.0.0' },
      { name: 'dsh-lan-migration', installedVersion: '0.16.22' },
    ],
    extraDependencies: [{ name: '@test/extra', installedVersion: '2.0.0' }],
  }
  const staged = {
    bundles: [{ name: '@test/a', installedVersion: '1.0.0' }],
    extraDependencies: [{ name: '@test/extra', installedVersion: '2.0.0' }],
  }
  const ok = compareStagedProfile(sourceProfile, staged)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.excludedPlugins, ['dsh-lan-migration'])
  assert.deepEqual(ok.missingBundles, [])
  const mismatch = compareStagedProfile(sourceProfile, {
    bundles: [{ name: '@test/a', installedVersion: '0.9.0' }],
    extraDependencies: [],
  })
  assert.equal(mismatch.ok, false)
  assert.deepEqual(mismatch.missingDependencies, ['@test/extra'])
  assert.equal(mismatch.versionMismatches.length, 1)
})

test('encrypted link profile endpoints stage the profile under the receiver state directory', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-profile-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = await createProfileFixture(root)
  const stateDir = path.join(root, 'receiver-state')
  await mkdir(stateDir, { recursive: true })
  const linkKey = randomBytes(32)
  const tracker = createOperationTracker()
  const pair = await prepareRelationshipPair({ noStoreStateDir: stateDir })
  const server = createReceiverServer({ stateDir, linkKey, progress: tracker, relationshipStore: pair.receiverRelationshipStore })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = new LinkClient({ baseUrl, key: linkKey, chunkBytes: 32 })
  const { sender: relationship } = pair
  const result = await syncProfileToTarget({ profileDir, client, relationship })
  assert.equal(result.synced, true)
  const receiveOperation = tracker.list().find(item => item.key === 'profile-receive')
  assert.equal(receiveOperation?.state, 'completed')
  assert.ok(receiveOperation.total > 0)
  assert.equal(receiveOperation.completed, receiveOperation.total)
  assert.equal(receiveOperation.result?.files, result.files)
  const state = await readProfileStagingState(stateDir)
  assert.equal(state.bundleId, result.staged.bundleId)
  assert.deepEqual(state.profile.bundles.map(item => item.name), ['@test/a'])
  const stagedRoot = path.join(stateDir, 'profile-staging', 'bundles', state.bundleId)
  assert.equal(await readFile(path.join(stagedRoot, 'node_modules', '@test', 'a', 'index.js'), 'utf8'), 'export const a = 1\n')
  await assert.rejects(stat(path.join(stagedRoot, 'node_modules', 'dsh-lan-migration')), { code: 'ENOENT' })
})
