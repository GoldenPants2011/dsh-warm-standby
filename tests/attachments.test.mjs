import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { scanAttachments } from '../src/attachments.js'

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

async function writeAttachment(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function createFixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-attachments-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'attachments', 'v1')
  const imageBytes = Buffer.from('image-bytes')
  const fileBytes = Buffer.from('file-bytes')
  const imageDigest = sha256(imageBytes)
  const fileDigest = sha256(fileBytes)
  const imagePath = path.join(root, 'objects', imageDigest.slice(0, 2), imageDigest)
  const canonicalFile = path.join(root, 'file-objects', fileDigest.slice(0, 2), fileDigest)
  const aliasFile = path.join(root, 'files', fileDigest.slice(0, 2), fileDigest, 'report.txt')
  await writeAttachment(imagePath, imageBytes)
  await writeAttachment(canonicalFile, fileBytes)
  await writeAttachment(aliasFile, fileBytes)
  return { home, root, imageBytes, fileBytes, imageDigest, fileDigest, imagePath, canonicalFile, aliasFile }
}

test('verifies canonical attachment objects and indexes display-name aliases', async t => {
  const fixture = await createFixture(t)
  const cache = new Map()
  const first = await scanAttachments({ dshHome: fixture.home, hashCache: cache })
  assert.equal(first.exists, true)
  assert.equal(first.hashMode, 'sha256-content')
  assert.deepEqual(first.counts, {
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
  assert.deepEqual(first.stats, { hashesFromCache: 0, hashesComputed: 2 })
  assert.deepEqual(first.issues, [])
  const image = first.objects.find(item => item.kind === 'image')
  assert.equal(image.digest, fixture.imageDigest)
  assert.equal(image.verified, true)
  assert.equal(image.relativePath, `attachments/v1/objects/${fixture.imageDigest.slice(0, 2)}/${fixture.imageDigest}`)
  const file = first.objects.find(item => item.kind === 'file')
  assert.equal(file.digest, fixture.fileDigest)
  assert.equal(first.aliases[0].name, 'report.txt')
  assert.equal(first.aliases[0].digest, fixture.fileDigest)
  assert.equal(first.aliases[0].valid, true)

  const second = await scanAttachments({ dshHome: fixture.home, hashCache: cache })
  assert.deepEqual(second.stats, { hashesFromCache: 2, hashesComputed: 0 })
  assert.equal(second.counts.verifiedObjects, 2)
})

test('reports digest mismatches and orphan aliases instead of treating them as verified', async t => {
  const fixture = await createFixture(t)
  const badDigest = sha256('expected-image')
  await writeAttachment(
    path.join(fixture.root, 'objects', badDigest.slice(0, 2), badDigest),
    Buffer.from('different-image'),
  )
  const orphanDigest = sha256('missing-file-object')
  await writeAttachment(
    path.join(fixture.root, 'files', orphanDigest.slice(0, 2), orphanDigest, 'orphan.txt'),
    Buffer.from('orphan'),
  )
  await writeAttachment(path.join(fixture.root, 'tmp', 'partial.tmp'), Buffer.from('partial'))
  await writeAttachment(path.join(fixture.root, 'unexpected.txt'), Buffer.from('unexpected'))

  const result = await scanAttachments({ dshHome: fixture.home })
  assert.equal(result.counts.imageObjects, 2)
  assert.equal(result.counts.verifiedObjects, 2)
  assert.equal(result.counts.invalidObjects, 1)
  assert.equal(result.counts.aliases, 2)
  assert.equal(result.counts.validAliases, 1)
  assert.equal(result.counts.invalidAliases, 1)
  assert.ok(result.issues.some(issue => issue.code === 'attachment_digest_mismatch'))
  assert.ok(result.issues.some(issue => issue.code === 'attachment_alias_target_missing'))
  assert.ok(result.issues.some(issue => issue.code === 'unexpected_attachment_entry'))
  const invalid = result.objects.find(item => item.digest === badDigest)
  assert.equal(invalid.verified, false)
  assert.equal(invalid.actualSha256, sha256('different-image'))
})

test('returns an empty index when the attachments root does not exist', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-attachments-empty-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const result = await scanAttachments({ dshHome: home })
  assert.equal(result.exists, false)
  assert.equal(result.objects.length, 0)
  assert.equal(result.counts.verifiedObjects, 0)
  assert.deepEqual(result.issues, [])
})
