import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  deriveLinkKeys,
  LinkError,
  openLinkPayload,
  parseLinkKey,
  readLinkKey,
  sealLinkPayload,
  writeNewLinkKey,
} from '../src/link-crypto.js'

test('seals and opens an authenticated encrypted link payload', () => {
  const key = randomBytes(32)
  const keys = deriveLinkKeys(key)
  assert.notDeepEqual(keys.sourceToTarget, keys.targetToSource)
  const plaintext = Buffer.from(JSON.stringify({ protocol: 1, hello: 'world' }))
  const envelope = sealLinkPayload({
    key: keys.sourceToTarget,
    purpose: 'ping',
    id: 'request-1',
    plaintext,
  })
  assert.notEqual(envelope.body, plaintext.toString('base64url'))
  const opened = openLinkPayload({ key: keys.sourceToTarget, purpose: 'ping', envelope })
  assert.equal(opened.id, 'request-1')
  assert.deepEqual(opened.plaintext, plaintext)
})

test('rejects tampered ciphertext, purpose, key and envelope fields', () => {
  const key = randomBytes(32)
  const keys = deriveLinkKeys(key)
  const envelope = sealLinkPayload({
    key: keys.sourceToTarget,
    purpose: 'staging-state',
    id: 'request-2',
    plaintext: Buffer.from('{"ok":true}'),
  })
  assert.throws(
    () => openLinkPayload({ key: keys.sourceToTarget, purpose: 'ping', envelope }),
    error => error instanceof LinkError && error.code === 'invalid_link_ciphertext',
  )
  assert.throws(
    () => openLinkPayload({ key: keys.targetToSource, purpose: 'staging-state', envelope }),
    error => error instanceof LinkError && error.code === 'invalid_link_ciphertext',
  )
  const tampered = { ...envelope, body: Buffer.from('tampered').toString('base64url') }
  assert.throws(
    () => openLinkPayload({ key: keys.sourceToTarget, purpose: 'staging-state', envelope: tampered }),
    error => error instanceof LinkError && error.code === 'invalid_link_ciphertext',
  )
  const wrongVersion = { ...envelope, v: 99 }
  assert.throws(
    () => openLinkPayload({ key: keys.sourceToTarget, purpose: 'staging-state', envelope: wrongVersion }),
    error => error instanceof LinkError && error.code === 'invalid_link_envelope',
  )
})

test('generates, reads and validates the 32-byte link key file', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-link-key-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'link-key.txt')
  await writeNewLinkKey(file)
  const text = await readFile(file, 'utf8')
  assert.equal(text.trim().length, 43)
  const key = await readLinkKey(file)
  assert.equal(key.length, 32)
  assert.deepEqual(parseLinkKey(text), key)
  await assert.rejects(
    () => writeNewLinkKey(file),
    error => error.code === 'EEXIST',
  )
  await writeFile(file, 'too-short', 'utf8')
  await assert.rejects(
    () => readLinkKey(file),
    error => error instanceof LinkError && error.code === 'invalid_link_key',
  )
  assert.throws(
    () => parseLinkKey('not-a-valid-key'),
    error => error instanceof LinkError && error.code === 'invalid_link_key',
  )
})
