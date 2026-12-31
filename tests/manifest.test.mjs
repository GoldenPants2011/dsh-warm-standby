import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildInventoryManifest, MANIFEST_SCHEMA } from '../src/manifest.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function zstdFrame(value) {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function writeJson(file, value) {
  await writeFileAt(file, JSON.stringify(value, null, 2))
}

async function createManifestFixture(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-manifest-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const dshHome = path.join(homeDir, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  await writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bundle'] } },
    dependencies: { 'demo-bundle': '1.0.0' },
  })
  const workspaceJson = JSON.stringify({
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'w-alpha',
      workspaceIds: ['w-alpha', 'w-beta'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        'w-alpha': {
          title: '演示A',
          defaultEnvironmentId: 'e-alpha',
          sessionIds: ['alpha'],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        'w-beta': {
          title: '演示B',
          defaultEnvironmentId: 'e-beta',
          sessionIds: ['beta'],
          updatedAt: '2026-01-03T00:00:00.000Z',
        },
      },
      environments: {
        'e-alpha': { resources: [{ kind: 'dir', path: 'X:\\demo-alpha' }] },
        'e-beta': { resources: [{ kind: 'dir', path: 'X:\\demo-beta' }] },
      },
    },
  }, null, 2)
  await writeFileAt(path.join(dshHome, 'storages', 'workspace.json'), workspaceJson)

  const alphaHeader = {
    type: 'session',
    version: 4,
    id: 'alpha',
    createdAt: '2026-01-01T00:00:00.000Z',
    cwd: 'X:\\demo-alpha',
    agentPreset: 'demo-preset',
  }
  const betaHeader = { ...alphaHeader, id: 'beta', cwd: 'X:\\demo-beta' }
  const alphaBytes = Buffer.concat([
    zstdFrame(alphaHeader),
    zstdFrame({ seq: 1, type: 'user/message' }),
    zstdFrame({ seq: 2, type: 'turn/end' }),
  ])
  const betaCompleteFrames = [
    zstdFrame(betaHeader),
    zstdFrame({ seq: 1, type: 'user/message' }),
    zstdFrame({ seq: 2, type: 'assistant/message' }),
  ]
  const betaTornFrame = zstdFrame({ seq: 3, type: 'turn/end' }).subarray(0, 5)
  const betaBytes = Buffer.concat([...betaCompleteFrames, betaTornFrame])
  const betaCompleteBytes = Buffer.concat(betaCompleteFrames)
  const alphaFile = path.join(dshHome, 'sessions', 'group-a', 'alpha', 'session.v4.jsonl.zstd')
  const betaFile = path.join(dshHome, 'sessions', 'group-b', 'beta', 'session.v4.jsonl.zstd')
  await writeFileAt(alphaFile, alphaBytes)
  await writeFileAt(betaFile, betaBytes)

  const imageBytes = Buffer.from('image-bytes')
  const fileBytes = Buffer.from('file-bytes')
  const imageDigest = sha256(imageBytes)
  const fileDigest = sha256(fileBytes)
  await writeFileAt(path.join(dshHome, 'attachments', 'v1', 'objects', imageDigest.slice(0, 2), imageDigest), imageBytes)
  await writeFileAt(path.join(dshHome, 'attachments', 'v1', 'file-objects', fileDigest.slice(0, 2), fileDigest), fileBytes)
  await writeFileAt(path.join(dshHome, 'attachments', 'v1', 'files', fileDigest.slice(0, 2), fileDigest, 'report.txt'), fileBytes)

  return {
    homeDir,
    dshHome,
    profileDir,
    alphaBytes,
    betaBytes,
    betaCompleteBytes,
    betaTornFrame,
    workspaceJson,
    imageBytes,
    fileBytes,
    imageDigest,
    fileDigest,
  }
}

function manifestOptions(fixture, hashCache) {
  return {
    homeDir: fixture.homeDir,
    dshHome: fixture.dshHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
    hashCache,
  }
}

test('builds a verified whitelist manifest for sessions, attachments and workspace registry', async t => {
  const fixture = await createManifestFixture(t)
  const cache = new Map()
  const manifest = await buildInventoryManifest(manifestOptions(fixture, cache))

  assert.equal(manifest.schema, MANIFEST_SCHEMA)
  assert.equal(manifest.mode, 'read-only')
  assert.equal(manifest.ready, true)
  assert.equal(manifest.dsh.version, '0.4.1-alpha.1')
  assert.deepEqual(manifest.whitelist.included.map(item => item.key), ['sessions', 'attachments', 'workspace'])
  assert.ok(manifest.whitelist.excluded.some(item => item.key === 'side-effects'))
  assert.ok(manifest.profile.sessionPresets.includes('demo-preset'))
  assert.equal(manifest.profile.bundleCount, 1)

  assert.equal(manifest.sessions.count, 2)
  assert.equal(manifest.sessions.invalidCount, 0)
  assert.equal(manifest.sessions.tornCount, 1)
  assert.equal(manifest.sessions.changingCount, 0)
  assert.equal(manifest.sessions.totalFrames, 6)
  assert.equal(manifest.sessions.frameValidationFailures, 0)
  assert.equal(manifest.sessions.framesWithoutChecksum, 0)
  const alpha = manifest.sessions.items.find(item => item.id === 'alpha')
  assert.equal(alpha.valid, true)
  assert.equal(alpha.stable, true)
  assert.equal(alpha.complete, true)
  assert.equal(alpha.completeFrames, 3)
  assert.equal(alpha.tornTailBytes, 0)
  assert.equal(alpha.header.type, 'session')
  assert.equal(alpha.header.version, 4)
  assert.equal(alpha.header.id, 'alpha')
  assert.equal(alpha.headerIdMatchesDirectory, true)
  assert.equal(alpha.wholeSha256, sha256(fixture.alphaBytes))
  assert.equal(alpha.prefixSha256, alpha.wholeSha256)
  const beta = manifest.sessions.items.find(item => item.id === 'beta')
  assert.equal(beta.valid, true)
  assert.equal(beta.stable, true)
  assert.equal(beta.complete, false)
  assert.equal(beta.completeFrames, 3)
  assert.equal(beta.tornTailBytes, fixture.betaTornFrame.length)
  assert.equal(beta.completeBytes, fixture.betaCompleteBytes.length)
  assert.equal(beta.wholeSha256, sha256(fixture.betaBytes))
  assert.equal(beta.prefixSha256, sha256(fixture.betaCompleteBytes))
  assert.notEqual(beta.wholeSha256, beta.prefixSha256)

  assert.equal(manifest.attachments.exists, true)
  assert.deepEqual(manifest.attachments.counts, {
    imageObjects: 1,
    imageBytes: fixture.imageBytes.length,
    fileObjects: 1,
    fileBytes: fixture.fileBytes.length,
    objectBytes: fixture.imageBytes.length + fixture.fileBytes.length,
    verifiedObjects: 2,
    invalidObjects: 0,
    aliases: 1,
    validAliases: 1,
    invalidAliases: 0,
  })
  assert.equal(manifest.attachments.objects.find(item => item.kind === 'image').digest, fixture.imageDigest)
  assert.equal(manifest.attachments.objects.find(item => item.kind === 'file').digest, fixture.fileDigest)
  assert.equal(manifest.workspace.exists, true)
  assert.equal(manifest.workspace.sha256, sha256(fixture.workspaceJson))
  assert.equal(manifest.workspace.defaultWorkspaceId, 'w-alpha')
  assert.equal(manifest.workspace.workspaces.length, 2)
  assert.deepEqual(manifest.issues, [])
  assert.equal(cache.size, 2)
  assert.equal(manifest.hashCache.hashesComputed, 2)
  assert.equal(manifest.hashCache.hashesFromCache, 0)

  const second = await buildInventoryManifest(manifestOptions(fixture, cache))
  assert.equal(second.hashCache.hashesComputed, 0)
  assert.equal(second.hashCache.hashesFromCache, 2)
})

test('marks a manifest unready when a session log is structurally invalid', async t => {
  const fixture = await createManifestFixture(t)
  await writeFileAt(
    path.join(fixture.dshHome, 'sessions', 'group-a', 'alpha', 'session.v4.jsonl.zstd'),
    Buffer.from('not a zstd session'),
  )
  const manifest = await buildInventoryManifest(manifestOptions(fixture, new Map()))
  assert.equal(manifest.ready, false)
  assert.equal(manifest.sessions.invalidCount, 1)
  const alpha = manifest.sessions.items.find(item => item.id === 'alpha')
  assert.equal(alpha.valid, false)
  assert.equal(alpha.completeFrames, 0)
  assert.ok(alpha.issues.some(issue => issue.code === 'session_frame_invalid'))
  assert.ok(manifest.issues.some(issue => issue.scope === 'session' && issue.level === 'error'))
  assert.equal(manifest.attachments.counts.verifiedObjects, 2)
})
