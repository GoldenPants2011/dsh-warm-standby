import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LinkClient } from '../src/link-client.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { prepareRelationshipPair, senderRelationship } from './helpers/relationship-fixture.mjs'
import {
  buildWorkspaceFileManifest,
  readWorkspaceFilesStagingState,
  safeWorkspaceFileRelativePath,
  syncWorkspaceFilesToTarget,
  WorkspaceFilesStagingStore,
  WorkspaceFilesSyncError,
  readWorkspaceFilesSelection,
  workspaceManifestFingerprint,
  writeWorkspaceFilesSelection,
} from '../src/workspace-files-sync.js'

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function createWorkspace(root) {
  const workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(workspace, 'bigdir'), { recursive: true })
  await mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(path.join(workspace, 'docs'), { recursive: true })
  await writeFile(path.join(workspace, 'README.md'), 'readme\n')
  await writeFile(path.join(workspace, 'src', 'app.js'), 'export const app = 1\n')
  await writeFile(path.join(workspace, 'docs', 'copy.txt'), 'readme\n')
  await writeFile(path.join(workspace, 'bigdir', 'blob.bin'), Buffer.alloc(128, 2))
  await writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module\n')
  await writeFile(path.join(workspace, '.env'), 'SECRET=never-read\n')
  return workspace
}

function chunkPacket({ syncId, digest, offset, data }) {
  const header = Buffer.from(JSON.stringify({ protocol: 1, syncId, digest, offset }), 'utf8')
  const packet = Buffer.allocUnsafe(4 + header.length + data.length)
  packet.writeUInt32BE(header.length, 0)
  header.copy(packet, 4)
  data.copy(packet, 4 + header.length)
  return packet
}

function fakeClient(store, relationship, chunkBytes = 16) {
  return {
    chunkBytes,
    async workspaceFilesBegin(payload) {
      return store.begin({ ...payload, relationship })
    },
    async sendWorkspaceObjectChunk({ syncId, digest, offset, data }) {
      return store.writeChunkPacket(chunkPacket({ syncId, digest, offset, data }))
    },
    async workspaceFilesFinish(syncId) {
      return store.finish({ syncId })
    },
  }
}

test('workspace file manifest hashes all regular files, including gitignored and credential files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-manifest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const workspaces = [{ id: 'w1', title: 'Workspace one', path: workspace }]
  const defaultManifest = await buildWorkspaceFileManifest({ workspaces })
  assert.equal(defaultManifest.manifest.summary.workspaceCount, 1)
  assert.equal(defaultManifest.manifest.summary.fileCount, 6)
  assert.equal(defaultManifest.manifest.summary.uniqueObjects, 5)
  const paths = defaultManifest.manifest.workspaces[0].files.map(file => file.relativePath)
  assert.deepEqual(paths, [
    '.env',
    'README.md',
    'bigdir/blob.bin',
    'docs/copy.txt',
    'node_modules/pkg/index.js',
    'src/app.js',
  ])
  const readme = defaultManifest.manifest.workspaces[0].files.find(file => file.relativePath === 'README.md')
  assert.equal(readme.sha256, sha256(Buffer.from('readme\n')))
  assert.equal(JSON.stringify(defaultManifest.manifest).includes(workspace), false)

  const opted = await buildWorkspaceFileManifest({
    workspaces,
    selectedOptionals: ['w1::bigdir'],
  })
  assert.equal(opted.manifest.summary.fileCount, 6)
  assert.ok(opted.manifest.workspaces[0].files.some(file => file.relativePath === 'bigdir/blob.bin'))
  assert.ok(opted.sourceFiles.some(file => file.relativePath === 'bigdir/blob.bin'))
  assert.equal(opted.manifest.selectedOptionals[0], 'w1::bigdir')
})

test('workspace file sync uploads content-addressed objects and reuses unchanged objects on the next run', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const stateDir = path.join(root, 'receiver-state')
  const store = new WorkspaceFilesStagingStore({ stateDir })
  const relationship = senderRelationship()
  const workspaces = [{ id: 'w1', title: 'Workspace one', path: workspace }]
  const client = fakeClient(store, relationship, 16)

  const first = await syncWorkspaceFilesToTarget({ workspaces, client, relationship })
  assert.equal(first.synced, true)
  assert.equal(first.files, 6)
  assert.equal(first.uploadedObjects, 5)
  assert.equal(first.reusedObjects, 0)
  assert.equal(first.chunks > 1, true)
  const state = await readWorkspaceFilesStagingState(stateDir)
  assert.equal(state.schema, 'dsh-warm-standby/workspace-files-staging@1')
  assert.equal(state.summary.fileCount, 6)
  assert.equal(state.summary.uniqueObjects, 5)
  const readmeDigest = sha256(Buffer.from('readme\n'))
  assert.equal(
    await readFile(path.join(stateDir, 'workspace-files-staging', 'objects', readmeDigest.slice(0, 2), readmeDigest), 'utf8'),
    'readme\n',
  )
  const envDigest = sha256(Buffer.from('SECRET=never-read\n'))
  assert.equal(
    await readFile(path.join(stateDir, 'workspace-files-staging', 'objects', envDigest.slice(0, 2), envDigest), 'utf8'),
    'SECRET=never-read\n',
  )

  const second = await syncWorkspaceFilesToTarget({ workspaces, client, relationship })
  assert.equal(second.uploadedObjects, 0)
  assert.equal(second.uploadedBytes, 0)
  assert.equal(second.reusedObjects, 5)

  await writeFile(path.join(workspace, 'src', 'app.js'), 'export const app = 2\n')
  const third = await syncWorkspaceFilesToTarget({ workspaces, client, relationship })
  assert.equal(third.uploadedObjects, 1)
  assert.equal(third.files, 6)
  const oldDigest = sha256(Buffer.from('export const app = 1\n'))
  await assert.rejects(stat(path.join(stateDir, 'workspace-files-staging', 'objects', oldDigest.slice(0, 2), oldDigest)), { code: 'ENOENT' })
  const newDigest = sha256(Buffer.from('export const app = 2\n'))
  assert.equal(
    await readFile(path.join(stateDir, 'workspace-files-staging', 'objects', newDigest.slice(0, 2), newDigest), 'utf8'),
    'export const app = 2\n',
  )
})

test('workspace file staging accepts gitignored paths, rejects traversal and detects tampered object data', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const stateDir = path.join(root, 'receiver-state')
  const store = new WorkspaceFilesStagingStore({ stateDir })
  const { manifest } = await buildWorkspaceFileManifest({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
  })
  const relationship = senderRelationship()
  for (const relativePath of ['.git/config', '.env', 'node_modules/pkg/index.js', 'src/secret.pem']) {
    assert.equal(safeWorkspaceFileRelativePath(relativePath), relativePath)
  }
  for (const relativePath of ['../escape.txt', '/absolute.txt', 'a\\b.txt', 'C:/escape.txt', 'a//b.txt']) {
    const tampered = JSON.parse(JSON.stringify(manifest))
    tampered.workspaces[0].files[0].relativePath = relativePath
    await assert.rejects(
      () => store.begin({ syncId: `sync-bad-${Math.random().toString(36).slice(2, 10)}`, manifest: tampered, relationship }),
      error => error instanceof WorkspaceFilesSyncError,
    )
  }
  const syncId = 'sync-tamper-1'
  const begun = await store.begin({ syncId, manifest, relationship })
  const digest = begun.neededDigests[0]
  const size = manifest.workspaces[0].files.find(file => file.sha256 === digest).sizeBytes
  await store.writeChunk({ syncId, digest, offset: 0, data: Buffer.alloc(size, 9) })
  await assert.rejects(
    () => store.finish({ syncId }),
    error => error instanceof WorkspaceFilesSyncError && error.code === 'workspace_files_object_hash_mismatch',
  )
})

test('workspace file sync creates and verifies zero-byte objects', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  await writeFile(path.join(workspace, 'src', 'empty.txt'), Buffer.alloc(0))
  const stateDir = path.join(root, 'receiver-state')
  const store = new WorkspaceFilesStagingStore({ stateDir })
  const relationship = senderRelationship()
  const result = await syncWorkspaceFilesToTarget({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
    client: fakeClient(store, relationship, 16),
    relationship,
  })
  assert.equal(result.synced, true)
  assert.equal(result.files, 7)
  const emptyDigest = sha256(Buffer.alloc(0))
  const info = await stat(path.join(stateDir, 'workspace-files-staging', 'objects', emptyDigest.slice(0, 2), emptyDigest))
  assert.equal(info.size, 0)
})

test('receiver keeps the upload plan in memory across chunks and clears it after commit', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-plan-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const content = Buffer.from('cached plan content\n')
  await writeFile(path.join(workspace, 'only.txt'), content)
  const stateDir = path.join(root, 'receiver-state')
  const store = new WorkspaceFilesStagingStore({ stateDir })
  const relationship = senderRelationship()
  const { manifest } = await buildWorkspaceFileManifest({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
  })
  const syncId = 'sync-plan-cache-1'
  const begun = await store.begin({ syncId, manifest, relationship })
  assert.equal(begun.neededDigests.length, 1)
  const planFile = path.join(store.uploadDir(syncId), 'plan.json')
  await rename(planFile, `${planFile}.moved`)

  await store.writeChunk({ syncId, digest: begun.neededDigests[0], offset: 0, data: content })
  await store.finish({ syncId })
  assert.equal((await readWorkspaceFilesStagingState(stateDir)).summary.fileCount, 1)
  await assert.rejects(
    () => store.loadPlan(syncId),
    error => error instanceof WorkspaceFilesSyncError && error.code === 'workspace_files_upload_missing',
  )
})

test('resumed objects from an interrupted upload are verified and committed into the object store', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-resume-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const stateDir = path.join(root, 'receiver-state')
  const store = new WorkspaceFilesStagingStore({ stateDir })
  const relationship = senderRelationship()
  const { manifest, sourceFiles } = await buildWorkspaceFileManifest({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
  })
  const dataByDigest = new Map()
  for (const file of sourceFiles) dataByDigest.set(file.sha256, await readFile(file.sourcePath))

  const first = await store.begin({ syncId: 'sync-interrupted-1', manifest, relationship })
  const resumedDigest = first.neededDigests[0]
  await store.writeChunk({
    syncId: 'sync-interrupted-1',
    digest: resumedDigest,
    offset: 0,
    data: dataByDigest.get(resumedDigest),
  })

  const second = await store.begin({ syncId: 'sync-resumed-2', manifest, relationship })
  assert.equal(second.neededDigests.includes(resumedDigest), false)
  for (const digest of second.neededDigests) {
    await store.writeChunk({
      syncId: 'sync-resumed-2',
      digest,
      offset: 0,
      data: dataByDigest.get(digest),
    })
  }
  await store.finish({ syncId: 'sync-resumed-2' })
  const state = await readWorkspaceFilesStagingState(stateDir)
  assert.equal(state.summary.uniqueObjects, manifest.summary.uniqueObjects)
  for (const digest of dataByDigest.keys()) {
    const info = await stat(path.join(stateDir, 'workspace-files-staging', 'objects', digest.slice(0, 2), digest))
    assert.equal(info.size, dataByDigest.get(digest).length)
  }
  const uploads = await readdir(path.join(stateDir, 'workspace-files-staging', 'uploads')).catch(() => [])
  assert.deepEqual(uploads, [])
})

test('workspace file sync works over the encrypted link endpoints', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const stateDir = path.join(root, 'receiver-state')
  await mkdir(stateDir, { recursive: true })
  const linkKey = randomBytes(32)
  const pair = await prepareRelationshipPair({ noStoreStateDir: stateDir })
  const server = createReceiverServer({ stateDir, linkKey, relationshipStore: pair.receiverRelationshipStore })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = new LinkClient({ baseUrl, key: linkKey, chunkBytes: 32 })
  const { sender: relationship } = pair
  const result = await syncWorkspaceFilesToTarget({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
    selectedOptionals: ['w1::bigdir'],
    client,
    relationship,
  })
  assert.equal(result.synced, true)
  assert.equal(result.files, 6)
  assert.equal(result.uploadedObjects, 5)
  const state = await readWorkspaceFilesStagingState(stateDir)
  assert.equal(state.summary.fileCount, 6)
  assert.ok(state.manifest.workspaces[0].files.some(file => file.relativePath === 'bigdir/blob.bin'))
  assert.ok(state.manifest.workspaces[0].files.some(file => file.relativePath === '.env'))
  assert.ok(state.manifest.workspaces[0].files.some(file => file.relativePath === 'node_modules/pkg/index.js'))
})

test('manifest fingerprint is stable across timestamps and selection file persists', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-fingerprint-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const { manifest } = await buildWorkspaceFileManifest({
    workspaces: [{ id: 'w1', title: 'Workspace one', path: workspace }],
  })
  const first = workspaceManifestFingerprint(manifest)
  const second = workspaceManifestFingerprint({ ...manifest, generatedAt: '2099-01-01T00:00:00.000Z' })
  assert.equal(first, second)
  const changed = workspaceManifestFingerprint({ ...manifest, selectedOptionals: ['w1::bigdir'] })
  assert.notEqual(first, changed)
  const other = workspaceManifestFingerprint({
    ...manifest,
    workspaces: [{
      ...manifest.workspaces[0],
      files: [{ ...manifest.workspaces[0].files[0], sha256: 'a'.repeat(64) }, ...manifest.workspaces[0].files.slice(1)],
    }],
  })
  assert.notEqual(first, other)

  const stateDir = path.join(root, 'source-state')
  assert.equal(await readWorkspaceFilesSelection(stateDir), null)
  await writeWorkspaceFilesSelection(stateDir, {
    selectedOptionals: ['w1::bigdir'],
    excludedWorkspaceIds: ['w2'],
  })
  assert.deepEqual(await readWorkspaceFilesSelection(stateDir), {
    selectedOptionals: ['w1::bigdir'],
    excludedWorkspaceIds: ['w2'],
  })
})
