import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createActivationConfirmation } from '../src/activation-confirmation.js'
import { runSourceActivation } from '../src/activation-run.js'
import { LinkClient } from '../src/link-client.js'
import { LinkError } from '../src/link-crypto.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { failbackSourceOwnership } from '../src/role-failback.js'
import { evaluateRolePair, RoleStateStore, roleStateSummary } from '../src/role-state.js'
import { encodeWorkspaceGroup } from '../src/session-alignment.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function frame(lines) {
  return zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function createFixture(root) {
  const sourceW1 = path.join(root, 'source', 'w1')
  const sourceW2 = path.join(root, 'source', 'w2')
  const orphanRoot = path.join(root, 'source', 'orphan')
  const targetW1 = path.join(root, 'target', 'w1')
  const stagingDir = path.join(root, 'staging')
  const dshHome = path.join(root, 'target-dsh')
  const stateDir = path.join(root, 'receiver-state')
  const objectsRoot = path.join(stateDir, 'workspace-files-staging', 'objects')
  await mkdir(targetW1, { recursive: true })
  await mkdir(path.join(stagingDir, 'storages'), { recursive: true })
  await mkdir(path.join(stagingDir, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
  await mkdir(path.join(dshHome, 'sessions', 'old-group', 'old-dir'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments', 'v1', 'objects', 'bb'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await new RoleStateStore({ stateDir, localRole: 'target' }).ensure()

  const buf1 = Buffer.concat([
    frame([JSON.stringify({ type: 'session', version: 4, id: 'session-1', createdAt: 1000, isSeeded: false, cwd: sourceW1 })]),
    frame([JSON.stringify({ type: 'a', seq: 1, data: { cwd: sourceW1, path: path.join(sourceW1, 'file.txt') } })]),
    frame([JSON.stringify({ type: 'session/title', seq: 2, time: 2000, data: { title: '恢复后的会话标题' } })]),
  ])
  const buf2 = frame([JSON.stringify({ type: 'session', version: 4, id: 'session-2', cwd: sourceW2 })])
  const buf3 = frame([JSON.stringify({ type: 'session', version: 4, id: 'session-3', cwd: orphanRoot })])
  const group1 = encodeWorkspaceGroup(sourceW1)
  const group2 = encodeWorkspaceGroup(sourceW2)
  const group3 = encodeWorkspaceGroup(orphanRoot)
  const rel1 = 'sessions/' + group1 + '/dir1/session.v4.jsonl.zstd'
  const rel2 = 'sessions/' + group2 + '/dir2/session.v4.jsonl.zstd'
  const rel3 = 'sessions/' + group3 + '/dir3/session.v4.jsonl.zstd'
  await writeFileAt(path.join(stagingDir, ...rel1.split('/')), buf1)
  await writeFileAt(path.join(stagingDir, ...rel2.split('/')), buf2)
  await writeFileAt(path.join(stagingDir, ...rel3.split('/')), buf3)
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

  const manifest = {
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
        { id: 's1', group: group1, relativePath: rel1, header: { id: 'session-1', cwd: sourceW1 }, workspaceTitles: ['W1'], completeFrames: 3, completeBytes: buf1.length },
        { id: 's2', group: group2, relativePath: rel2, header: { id: 'session-2', cwd: sourceW2 }, workspaceTitles: ['W2'], completeFrames: 1, completeBytes: buf2.length },
        { id: 's3', group: group3, relativePath: rel3, header: { id: 'session-3', cwd: orphanRoot }, workspaceTitles: [], completeFrames: 1, completeBytes: buf3.length },
      ],
    },
  }
  const stagingState = {
    schema: 'dsh-warm-standby/staging-state@1',
    role: 'standby-target',
    updatedAt: '2026-01-02T00:00:00.000Z',
    manifest,
  }
  await writeFile(path.join(stateDir, 'staging-state.json'), JSON.stringify(stagingState, null, 2))
  await writeFile(path.join(stateDir, 'activation-backup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/activation-backup@1',
    createdAt: '2026-01-02T00:00:00.000Z',
    backupName: 'dsh-test',
  }))

  const content = 'new-workspace-file'
  const fileSha = sha256(Buffer.from(content))
  await writeFileAt(path.join(objectsRoot, fileSha.slice(0, 2), fileSha), content)
  await writeFile(path.join(targetW1, 'hello.txt'), 'old-workspace-file')
  const workspaceFilesManifest = {
    schema: 'dsh-warm-standby/workspace-files-manifest@1',
    generatedAt: '2026-01-02T00:00:00.000Z',
    policy: { name: 'warm-standby-default-safe-v1', largeDirBytes: 1024 },
    selectedOptionals: [],
    workspaces: [{
      workspaceId: 'w1',
      title: 'W1',
      files: [{ relativePath: 'hello.txt', sizeBytes: Buffer.byteLength(content), sha256: fileSha }],
    }],
    summary: { workspaceCount: 1, fileCount: 1, totalBytes: Buffer.byteLength(content), uniqueObjects: 1 },
  }
  await writeFile(path.join(stateDir, 'workspace-files-staging-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/workspace-files-staging@1',
    updatedAt: '2026-01-02T00:00:00.000Z',
    manifest: workspaceFilesManifest,
    summary: workspaceFilesManifest.summary,
  }, null, 2))
  const pathMappingStore = {
    async readOrNull() {
      return {
        entries: [
          { workspaceId: 'w1', title: 'W1', sourcePath: sourceW1, targetPath: targetW1 },
          { workspaceId: 'w2', title: 'W2', sourcePath: sourceW2, excluded: true },
        ],
      }
    },
  }
  return {
    stateDir,
    stagingDir,
    dshHome,
    targetW1,
    sourceW1,
    pathMappingStore,
    fencedSource: {
      schema: 'dsh-warm-standby/role-state@1',
      localRole: 'source',
      state: 'fenced',
      owner: 'source',
      generation: 1,
      activationId: 'activation-link-1',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
  }
}

test('encrypted activation link applies workspace files, DSH data and then target claim', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const linkKey = randomBytes(32)
  const server = createReceiverServer({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    linkKey,
    dshHome: fixture.dshHome,
    systemProbe: async () => ({ dshProcessCount: 0 }),
    pathMappingStore: fixture.pathMappingStore,
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const client = new LinkClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: linkKey })
  const payload = {
    activationId: 'activation-link-1',
    generation: 1,
    sourceRole: fixture.fencedSource,
  }

  const workspace = await client.activationApplyWorkspaceFiles(payload)
  assert.equal(workspace.ok, true)
  assert.equal(workspace.result.overwrittenFiles, 1)
  assert.equal(await readFile(path.join(fixture.targetW1, 'hello.txt'), 'utf8'), 'new-workspace-file')
  assert.equal((await stat(path.join(fixture.stateDir, 'workspace-files-apply-run.json'))).isFile(), true)

  const dsh = await client.activationApplyDshData(payload)
  assert.equal(dsh.ok, true)
  assert.equal(dsh.result.sessions, 1)
  assert.equal(dsh.result.sessionsSkipped, 2)
  assert.equal((await stat(path.join(fixture.stateDir, 'activation-apply-run.json'))).isFile(), true)
  const projectionDir = path.join(fixture.dshHome, 'storages', 'session_projcache', 'sessions')
  const projectionFiles = await readdir(projectionDir)
  assert.ok(projectionFiles.length >= 1)
  const projectionDocument = JSON.parse(await readFile(path.join(projectionDir, projectionFiles[0]), 'utf8'))
  assert.equal(projectionDocument.version, 7)
  assert.equal(typeof projectionDocument.record.rows.title, 'object')
  assert.equal(projectionDocument.record.rows.title.val, '恢复后的会话标题')
  assert.equal(projectionDocument.record.identity.cwd, fixture.targetW1)

  const claimed = await client.activationClaim({ activationId: 'activation-link-1', generation: 1 })
  assert.equal(claimed.roleState.state, 'active')
  assert.equal(claimed.roleState.owner, 'target')
  assert.equal(claimed.roleState.generation, 2)
})

test('encrypted activation link refuses unconfirmed requests and a source that is not fenced', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-link-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const linkKey = randomBytes(32)
  const server = createReceiverServer({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    linkKey,
    dshHome: fixture.dshHome,
    systemProbe: async () => ({ dshProcessCount: 0 }),
    pathMappingStore: fixture.pathMappingStore,
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const client = new LinkClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: linkKey })
  const basePayload = {
    protocol: 1,
    activationId: 'activation-link-1',
    generation: 1,
    sourceRole: fixture.fencedSource,
  }
  await assert.rejects(
    () => client.request('activation-workspace-apply', 'activation/apply-workspace-files', basePayload),
    error => error instanceof LinkError && error.code === 'activation_apply_confirmation_required',
  )
  await assert.rejects(
    () => client.activationApplyWorkspaceFiles({
      activationId: 'activation-link-1',
      generation: 1,
      sourceRole: { ...fixture.fencedSource, state: 'active' },
    }),
    error => error instanceof LinkError && error.code === 'activation_source_not_fenced',
  )
  await assert.rejects(stat(path.join(fixture.stateDir, 'workspace-files-apply-run.json')), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(fixture.targetW1, 'hello.txt'), 'utf8'), 'old-workspace-file')
})

test('isolated activation drill runs end to end using only temporary directories', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activation-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const sourceStateDir = path.join(root, 'source-state')
  await mkdir(sourceStateDir, { recursive: true })
  const roleStore = new RoleStateStore({ stateDir: sourceStateDir, localRole: 'source' })
  const sourceRole = await roleStore.ensure()
  const confirmation = await createActivationConfirmation({
    stateDir: sourceStateDir,
    generation: sourceRole.generation,
    sourceRole,
    targetRole: { state: 'standby', owner: 'source', generation: sourceRole.generation },
    now: new Date('2026-01-03T00:00:00.000Z'),
    ttlMs: 15 * 60 * 1000,
  })
  const linkKey = randomBytes(32)
  const server = createReceiverServer({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    linkKey,
    dshHome: fixture.dshHome,
    systemProbe: async () => ({ dshProcessCount: 0 }),
    pathMappingStore: fixture.pathMappingStore,
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const client = new LinkClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, key: linkKey })
  const pingBefore = await client.ping({ sourceRole })
  assert.equal(pingBefore.flow.index, 4)
  const runNow = new Date('2026-01-03T00:05:00.000Z')
  const run = await runSourceActivation({
    stateDir: sourceStateDir,
    roleStore,
    client,
    confirm: true,
    probeSource: async () => ({ dshProcessCount: 0, platform: 'win32' }),
    now: runNow,
    clock: () => runNow,
  })

  assert.equal(run.ok, true)
  assert.equal(run.activationId, confirmation.id)
  assert.equal(run.steps.length, 7)
  assert.ok(run.steps.every(step => step.state === 'done'))
  const finalSource = await roleStore.read()
  const finalTarget = JSON.parse(await readFile(path.join(fixture.stateDir, 'role-state.json'), 'utf8'))
  assert.equal(finalSource.state, 'fenced')
  assert.equal(finalSource.owner, 'target')
  assert.equal(finalSource.generation, 2)
  assert.equal(finalSource.activationId, confirmation.id)
  assert.equal(finalTarget.state, 'active')
  assert.equal(finalTarget.owner, 'target')
  assert.equal(finalTarget.generation, 2)
  assert.equal(finalTarget.activationId, confirmation.id)
  assert.equal(evaluateRolePair(finalSource, finalTarget).ok, true)

  assert.equal(await readFile(path.join(fixture.targetW1, 'hello.txt'), 'utf8'), 'new-workspace-file')
  const targetWorkspace = JSON.parse(await readFile(path.join(fixture.dshHome, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(Object.keys(targetWorkspace.tables.workspaces), ['w1'])
  assert.equal(targetWorkspace.tables.environments.e1.resources[0].path, fixture.targetW1)
  assert.equal((await stat(path.join(fixture.stateDir, 'workspace-files-apply-run.json'))).isFile(), true)
  assert.equal((await stat(path.join(fixture.stateDir, 'activation-apply-run.json'))).isFile(), true)

  const record = JSON.parse(await readFile(path.join(sourceStateDir, 'activation-run.json'), 'utf8'))
  assert.equal(record.runId, run.runId)
  assert.equal(record.ok, true)
  assert.equal(record.activationId, confirmation.id)
  const pingAfter = await client.ping({ sourceRole: roleStateSummary(finalSource) })
  assert.equal(pingAfter.flow.index, 6)

  const failbackSource = await failbackSourceOwnership({
    roleStore,
    activationId: confirmation.id,
    demote: async payload => {
      const response = await client.activationFailback(payload)
      assert.equal(response.roleState.state, 'standby')
      assert.equal(response.roleState.owner, 'source')
    },
    now: runNow,
  })
  assert.equal(failbackSource.state, 'active')
  assert.equal(failbackSource.owner, 'source')
  assert.equal(failbackSource.generation, 3)
  assert.equal(failbackSource.activationId, null)
  const targetAfterFailback = JSON.parse(await readFile(path.join(fixture.stateDir, 'role-state.json'), 'utf8'))
  assert.equal(targetAfterFailback.state, 'standby')
  assert.equal(targetAfterFailback.owner, 'source')
  assert.equal(targetAfterFailback.generation, 3)
  assert.equal(evaluateRolePair(failbackSource, targetAfterFailback).ok, true)
  await assert.rejects(stat(path.join(fixture.stateDir, 'activation-backup.json')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(fixture.stateDir, 'workspace-files-apply-run.json')), { code: 'ENOENT' })
  await assert.rejects(stat(path.join(fixture.stateDir, 'activation-apply-run.json')), { code: 'ENOENT' })
  const pingAfterFailback = await client.ping({ sourceRole: roleStateSummary(failbackSource) })
  assert.equal(pingAfterFailback.flow.index, 3)
  assert.ok(fixture.targetW1.startsWith(root))
  assert.ok(fixture.dshHome.startsWith(root))
  assert.ok(sourceStateDir.startsWith(root))
})
