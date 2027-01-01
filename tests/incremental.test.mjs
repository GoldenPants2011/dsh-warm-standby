import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compareManifestToBaseline, INCREMENTAL_SCHEMA } from '../src/incremental.js'
import { scanZstdFrames } from '../src/zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function frame(value) {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

function sessionEntry(id, bytes) {
  const scan = scanZstdFrames(bytes)
  const completeBytes = scan.tornStart ?? bytes.length
  return {
    id,
    relativePath: `sessions/demo/${id}/session.v4.jsonl.zstd`,
    workspaceTitles: [],
    modifiedAt: '2026-01-01T00:00:00.000Z',
    valid: true,
    stable: true,
    completeFrames: scan.frames.length,
    completeBytes,
    tornTailBytes: bytes.length - completeBytes,
    wholeSha256: sha256(bytes),
    prefixSha256: sha256(bytes.subarray(0, completeBytes)),
  }
}

async function writeSession(home, item, bytes) {
  const file = path.join(home, item.relativePath)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, bytes)
}

async function temporaryHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-incremental-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function objectEntry(kind, digest, sizeBytes) {
  return {
    kind,
    digest,
    sizeBytes,
    relativePath: `attachments/v1/${kind === 'image' ? 'objects' : 'file-objects'}/${digest.slice(0, 2)}/${digest}`,
    verified: true,
  }
}

function aliasEntry(digest, name) {
  return {
    digest,
    name,
    relativePath: `attachments/v1/files/${digest.slice(0, 2)}/${digest}/${name}`,
    valid: true,
  }
}

function workspace(id, title, sessionIds, isDefault) {
  return { id, title, path: `X:\\${id}`, sessionIds, isDefault }
}

function sampleManifest(home, sessions, options = {}) {
  const bundles = options.bundles ?? [{ name: 'bundle-a', installedVersion: '1.0.0', source: 'package' }]
  const extraDependencies = options.extraDependencies ?? []
  return {
    schema: 'dsh-warm-standby/inventory-manifest@1',
    ready: options.ready ?? true,
    issues: options.issues ?? [],
    dsh: { home, profile: 'desktop', version: options.version ?? '0.4.1-alpha.1' },
    sessions: { count: sessions.length, items: sessions },
    attachments: {
      objects: options.objects ?? [],
      aliases: options.aliases ?? [],
    },
    workspace: {
      sha256: options.workspaceSha ?? 'workspace-v1',
      defaultWorkspaceId: options.defaultWorkspaceId ?? 'w1',
      workspaces: options.workspaces ?? [workspace('w1', 'Demo A', ['alpha'], true)],
    },
    profile: {
      bundleCount: bundles.length,
      extraDependencyCount: extraDependencies.length,
      bundles,
      extraDependencies,
      sessionPresets: options.presets ?? ['preset-a'],
    },
  }
}

function baselineRecord(manifest) {
  return {
    schema: 'dsh-warm-standby/baseline@1',
    recordedAt: '2026-01-01T00:00:00.000Z',
    manifest,
  }
}

test('detects appended complete frames and new attachment/workspace/profile changes', async t => {
  const home = await temporaryHome(t)
  const header = { type: 'session', version: 4, id: 'alpha' }
  const originalFrames = [
    frame(header),
    frame({ seq: 1 }),
    frame({ seq: 2 }),
  ]
  const original = Buffer.concat(originalFrames)
  await writeSession(home, { relativePath: 'sessions/demo/alpha/session.v4.jsonl.zstd' }, original)
  const oldAlpha = sessionEntry('alpha', original)

  const imgA = objectEntry('image', 'a'.repeat(64), 10)
  const fileB = objectEntry('file', 'b'.repeat(64), 20)
  const imgC = objectEntry('image', 'c'.repeat(64), 30)
  const baseline = baselineRecord(sampleManifest(home, [oldAlpha], {
    objects: [imgA, fileB],
    aliases: [aliasEntry('b'.repeat(64), 'report.txt')],
    workspaceSha: 'workspace-v1',
    defaultWorkspaceId: 'w1',
    workspaces: [workspace('w1', 'Demo A', ['alpha'], true)],
  }))

  const addedFrames = [frame({ seq: 3 }), frame({ seq: 4 })]
  const addedBytes = Buffer.concat(addedFrames)
  const currentBytes = Buffer.concat([original, addedBytes])
  await writeSession(home, { relativePath: 'sessions/demo/alpha/session.v4.jsonl.zstd' }, currentBytes)
  const currentAlpha = sessionEntry('alpha', currentBytes)
  const current = sampleManifest(home, [currentAlpha], {
    objects: [fileB, imgC],
    aliases: [aliasEntry('b'.repeat(64), 'report.txt'), aliasEntry('b'.repeat(64), 'new.txt')],
    workspaceSha: 'workspace-v2',
    defaultWorkspaceId: 'w2',
    workspaces: [
      workspace('w1', 'Demo A renamed', ['alpha'], false),
      workspace('w2', 'Demo B', [], true),
    ],
    version: '0.4.2',
    bundles: [
      { name: 'bundle-a', installedVersion: '1.1.0', source: 'package' },
      { name: 'bundle-b', installedVersion: '1.0.0', source: 'package' },
    ],
    extraDependencies: [{ name: 'dep-x', installedVersion: '2.0.0', source: 'package' }],
    presets: ['preset-a', 'preset-b'],
  })

  const diff = await compareManifestToBaseline({ current, baseline })
  assert.equal(diff.schema, INCREMENTAL_SCHEMA)
  assert.equal(diff.compatible, true)
  assert.equal(diff.ready, true)
  assert.equal(diff.message, null)
  assert.equal(diff.summary.changed, true)
  assert.equal(diff.summary.needsTransfer, true)
  assert.equal(diff.summary.blockedCount, 0)

  assert.equal(diff.sessions.appended.length, 1)
  const appended = diff.sessions.appended[0]
  assert.equal(appended.id, 'alpha')
  assert.equal(appended.addedFrames, 2)
  assert.equal(appended.addedBytes, addedBytes.length)
  assert.equal(appended.fromByte, original.length)
  assert.equal(appended.toByte, currentBytes.length)
  assert.equal(appended.prefixVerified, true)
  assert.equal(diff.sessions.added.length, 0)
  assert.equal(diff.sessions.replaced.length, 0)
  assert.equal(diff.sessions.removed.length, 0)

  assert.equal(diff.attachments.addedObjects.length, 1)
  assert.equal(diff.attachments.addedObjects[0].digest, 'c'.repeat(64))
  assert.equal(diff.attachments.removedObjects.length, 1)
  assert.equal(diff.attachments.removedObjects[0].digest, 'a'.repeat(64))
  assert.equal(diff.attachments.unchangedObjects, 1)
  assert.equal(diff.attachments.addedAliases.length, 1)
  assert.equal(diff.attachments.addedAliases[0].name, 'new.txt')
  assert.equal(diff.attachments.unchangedAliases, 1)
  assert.equal(diff.attachments.removedAliases.length, 0)
  assert.equal(diff.summary.attachments.bytesToAdd, 30)
  assert.equal(diff.summary.sessions.bytesToCopy, addedBytes.length)
  assert.equal(diff.summary.transferBytes, addedBytes.length + 30)

  assert.equal(diff.workspace.changed, true)
  assert.equal(diff.workspace.defaultChanged, true)
  assert.equal(diff.workspace.added.length, 1)
  assert.equal(diff.workspace.removed.length, 0)
  assert.equal(diff.workspace.changedEntries.length, 1)
  assert.ok(diff.workspace.changedEntries[0].changedFields.includes('title'))
  assert.equal(diff.profile.changed, true)
  assert.equal(diff.profile.dshVersion.changed, true)
  assert.equal(diff.profile.bundles.added.length, 1)
  assert.equal(diff.profile.bundles.changed.length, 1)
  assert.equal(diff.profile.extraDependencies.added.length, 1)
  assert.deepEqual(diff.profile.sessionPresets.added, ['preset-b'])
  assert.equal(diff.summary.workspaceChanged, true)
  assert.equal(diff.summary.profileChanged, true)
})

test('partitions unchanged, added, removed, replaced and tail-only sessions', async t => {
  const home = await temporaryHome(t)

  const alphaBytes = Buffer.concat([frame({ type: 'session', id: 'alpha' }), frame({ seq: 1 })])
  const betaOldBytes = Buffer.concat([frame({ type: 'session', id: 'beta' }), frame({ seq: 1 }), frame({ seq: 2 })])
  const gammaBytes = Buffer.concat([frame({ type: 'session', id: 'gamma' }), frame({ seq: 1 })])
  const epsilonHeader = frame({ type: 'session', id: 'epsilon' })
  const epsilonBody = Buffer.concat([frame({ seq: 1 }), frame({ seq: 2 })])
  const epsilonOldTail = frame({ seq: 3 }).subarray(0, 5)
  const epsilonOldBytes = Buffer.concat([epsilonHeader, epsilonBody, epsilonOldTail])
  const epsilonNewBytes = Buffer.concat([epsilonHeader, epsilonBody, epsilonOldTail, Buffer.from([1, 2, 3, 4])])
  const deltaBytes = Buffer.concat([frame({ type: 'session', id: 'delta' }), frame({ seq: 1 })])

  const alphaOld = sessionEntry('alpha', alphaBytes)
  const betaOld = sessionEntry('beta', betaOldBytes)
  const gammaOld = sessionEntry('gamma', gammaBytes)
  const epsilonOld = sessionEntry('epsilon', epsilonOldBytes)

  await writeSession(home, alphaOld, alphaBytes)
  await writeSession(home, betaOld, betaOldBytes)
  await writeSession(home, gammaOld, gammaBytes)
  await writeSession(home, epsilonOld, epsilonOldBytes)

  const historyHeader = frame({ type: 'session', id: 'beta' })
  const betaCurrentBytes = Buffer.concat([historyHeader, frame({ seq: 101 }), frame({ seq: 102 })])
  await writeSession(home, betaOld, betaCurrentBytes)
  await writeSession(home, epsilonOld, epsilonNewBytes)
  const deltaCurrent = sessionEntry('delta', deltaBytes)
  await writeSession(home, deltaCurrent, deltaBytes)
  await unlink(path.join(home, gammaOld.relativePath))

  const baseline = baselineRecord(sampleManifest(home, [alphaOld, betaOld, gammaOld, epsilonOld]))
  const current = sampleManifest(home, [
    sessionEntry('alpha', alphaBytes),
    sessionEntry('beta', betaCurrentBytes),
    sessionEntry('epsilon', epsilonNewBytes),
    deltaCurrent,
  ])
  const diff = await compareManifestToBaseline({ current, baseline })

  assert.equal(diff.compatible, true)
  assert.equal(diff.summary.changed, true)
  assert.equal(diff.summary.needsTransfer, true)
  assert.equal(diff.sessions.unchanged, 1)
  assert.deepEqual(diff.sessions.added.map(item => item.id), ['delta'])
  assert.deepEqual(diff.sessions.removed.map(item => item.id), ['gamma'])
  assert.deepEqual(diff.sessions.replaced.map(item => item.id), ['beta'])
  assert.equal(diff.sessions.replaced[0].prefixVerified, false)
  assert.deepEqual(diff.sessions.tailPending.map(item => item.id), ['epsilon'])
  assert.equal(diff.sessions.tailPending[0].prefixVerified, true)
  assert.equal(diff.sessions.tailPending[0].previousTornTailBytes, 5)
  assert.equal(diff.sessions.tailPending[0].currentTornTailBytes, 9)
  assert.equal(diff.sessions.appended.length, 0)
  assert.equal(diff.summary.sessions.added, 1)
  assert.equal(diff.summary.sessions.removed, 1)
  assert.equal(diff.summary.sessions.replaced, 1)
  assert.equal(diff.summary.sessions.tailPending, 1)
  assert.equal(diff.summary.sessions.unchanged, 1)
  assert.equal(diff.summary.sessions.addedFrames, 2)
  assert.equal(diff.summary.sessions.bytesToCopy, deltaCurrent.completeBytes + diff.sessions.replaced[0].completeBytes)
  assert.equal(diff.attachments.addedObjects.length, 0)
  assert.equal(diff.workspace.changed, false)
  assert.equal(diff.profile.changed, false)
})

test('refuses to compare a baseline from a different DSH home or profile', async t => {
  const home = await temporaryHome(t)
  const baseline = baselineRecord(sampleManifest('C:\\other-dsh', []))
  const current = sampleManifest(home, [])
  const diff = await compareManifestToBaseline({ current, baseline })
  assert.equal(diff.compatible, false)
  assert.equal(diff.ready, false)
  assert.equal(diff.summary.changed, false)
  assert.match(diff.message, /DSH 数据目录或 profile/)
  assert.equal(diff.sessions.added.length, 0)
})

test('a role-switch baseline may compare across DSH homes while still verifying session content', async t => {
  const home = await temporaryHome(t)
  const bytes = Buffer.concat([
    frame({ type: 'session', version: 4, id: 'alpha' }),
    frame({ seq: 1 }),
  ])
  const entry = sessionEntry('alpha', bytes)
  await writeSession(home, entry, bytes)
  const baseline = baselineRecord(sampleManifest('C:\\old-active-dsh', [entry]))
  const current = sampleManifest(home, [sessionEntry('alpha', bytes)])
  const strict = await compareManifestToBaseline({ current, baseline })
  assert.equal(strict.compatible, false)
  const reusable = await compareManifestToBaseline({ current, baseline, allowRoleSwitchBaseline: true })
  assert.equal(reusable.compatible, true)
  assert.equal(reusable.ready, true)
  assert.equal(reusable.summary.changed, false)
  assert.equal(reusable.summary.needsTransfer, false)
  assert.equal(reusable.sessions.unchanged, 1)
  assert.equal(reusable.sessions.added.length, 0)
  assert.equal(reusable.sessions.replaced.length, 0)
})

test('counts invalid new sessions, invalid objects and invalid aliases as blockers', async t => {
  const home = await temporaryHome(t)
  const baseline = baselineRecord(sampleManifest(home, []))
  const invalidSession = {
    id: 'broken',
    relativePath: 'sessions/demo/broken/session.v4.jsonl.zstd',
    workspaceTitles: [],
    completeFrames: 0,
    completeBytes: 0,
    valid: false,
    stable: true,
  }
  const current = sampleManifest(home, [invalidSession], {
    ready: false,
    objects: [{ ...objectEntry('image', 'd'.repeat(64), 3), verified: false, actualSha256: 'e'.repeat(64) }],
    aliases: [{ ...aliasEntry('b'.repeat(64), 'orphan.txt'), valid: false }],
  })
  const diff = await compareManifestToBaseline({ current, baseline })
  assert.equal(diff.compatible, true)
  assert.equal(diff.ready, false)
  assert.equal(diff.sessions.added.length, 0)
  assert.equal(diff.sessions.blocked.length, 1)
  assert.equal(diff.attachments.addedObjects.length, 0)
  assert.equal(diff.attachments.invalidObjects.length, 1)
  assert.equal(diff.attachments.invalidAliases.length, 1)
  assert.equal(diff.summary.blockedCount, 3)
  assert.equal(diff.summary.changed, true)
  assert.equal(diff.summary.needsTransfer, false)
})
