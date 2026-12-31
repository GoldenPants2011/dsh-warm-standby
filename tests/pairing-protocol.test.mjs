import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canonicalPairingTranscript,
  createPairingSession,
  derivePairingMaterial,
  encodePairingBase32,
  openPairingPayload,
  PairingError,
  sealPairingPayload,
  validatePairingInvite,
} from '../src/pairing-protocol.js'

const FIXED_NOW = Date.parse('2027-01-01T00:00:00.000Z')

function sessions() {
  const source = createPairingSession({
    role: 'source',
    displayName: 'Source workstation',
    ttlMs: 60_000,
    now: FIXED_NOW,
  })
  const target = createPairingSession({
    role: 'target',
    displayName: 'Target workstation',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
    now: FIXED_NOW,
  })
  return { source, target }
}

test('pairing sessions derive identical fresh keys and verification codes on both ends', () => {
  const { source, target } = sessions()
  const sourceMaterial = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: target.invite,
    role: 'source',
    privateKey: source.privateKey,
  })
  const targetMaterial = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: target.invite,
    role: 'target',
    privateKey: target.privateKey,
  })

  assert.equal(sourceMaterial.sessionKey.length, 32)
  assert.equal(sourceMaterial.linkKey.length, 32)
  assert.deepEqual(sourceMaterial.sessionKey, targetMaterial.sessionKey)
  assert.deepEqual(sourceMaterial.linkKey, targetMaterial.linkKey)
  assert.equal(sourceMaterial.linkKeyFingerprint, targetMaterial.linkKeyFingerprint)
  assert.equal(sourceMaterial.verificationCode, targetMaterial.verificationCode)
  assert.match(sourceMaterial.verificationCode, /^[A-Z2-7]{4}-[A-Z2-7]{4}$/)

  // Discovery data is public; the derived long-term link key must never appear there.
  const inviteJson = JSON.stringify([source.invite, target.invite])
  assert.equal(inviteJson.includes(sourceMaterial.linkKey.toString('base64url')), false)
  assert.equal(inviteJson.includes(sourceMaterial.sessionKey.toString('base64url')), false)
  assert.equal('privateKey' in source.invite, false)
  assert.equal('privateKey' in target.invite, false)
  assert.equal('linkKey' in source.invite, false)
  assert.equal('linkKey' in target.invite, false)
})

test('changing a displayed identity or target port changes the transcript and derived material', () => {
  const { source, target } = sessions()
  const original = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: target.invite,
    role: 'source',
    privateKey: source.privateKey,
  })
  const alteredTarget = validatePairingInvite({ ...target.invite, displayName: 'Spoofed target' })
  const altered = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: alteredTarget,
    role: 'source',
    privateKey: source.privateKey,
  })
  const alteredPort = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: validatePairingInvite({ ...target.invite, linkPort: 43180 }),
    role: 'source',
    privateKey: source.privateKey,
  })
  assert.notEqual(
    canonicalPairingTranscript(source.invite, target.invite),
    canonicalPairingTranscript(source.invite, alteredTarget),
  )
  assert.notDeepEqual(original.linkKey, altered.linkKey)
  assert.notDeepEqual(original.linkKey, alteredPort.linkKey)
  assert.notEqual(original.verificationCode, altered.verificationCode)
})

test('pairing messages are authenticated with AES-256-GCM and bound to purpose and context', () => {
  const { source, target } = sessions()
  const material = derivePairingMaterial({
    sourceInvite: source.invite,
    targetInvite: target.invite,
    role: 'source',
    privateKey: source.privateKey,
  })
  const envelope = sealPairingPayload({
    sessionKey: material.sessionKey,
    transcriptHash: material.transcriptHash,
    purpose: 'request',
    context: 'request-1',
    payload: { type: 'pairing-request', nonce: 'n1' },
  })
  const opened = openPairingPayload({
    sessionKey: material.sessionKey,
    transcriptHash: material.transcriptHash,
    purpose: 'request',
    context: 'request-1',
    envelope,
  })
  assert.deepEqual(opened, { type: 'pairing-request', nonce: 'n1' })
  assert.notEqual(envelope.body, JSON.stringify(opened))

  assert.throws(
    () => openPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'commit',
      context: 'request-1',
      envelope,
    }),
    error => error instanceof PairingError && error.code === 'pairing_message_invalid',
  )
  assert.throws(
    () => openPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'request',
      context: 'request-2',
      envelope,
    }),
    error => error instanceof PairingError && error.code === 'pairing_message_invalid',
  )

  const tampered = {
    ...envelope,
    body: Buffer.from(Buffer.from(envelope.body, 'base64url')).reverse().toString('base64url'),
  }
  assert.throws(
    () => openPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'request',
      context: 'request-1',
      envelope: tampered,
    }),
    error => error instanceof PairingError && error.code === 'pairing_message_invalid',
  )
  assert.throws(
    () => openPairingPayload({
      sessionKey: Buffer.alloc(32, 7),
      transcriptHash: material.transcriptHash,
      purpose: 'request',
      context: 'request-1',
      envelope,
    }),
    error => error instanceof PairingError && error.code === 'pairing_message_invalid',
  )
})

test('pairing invite validation rejects role mismatches, bad keys, impossible ports and excess TTL', () => {
  const { source, target } = sessions()
  assert.equal(validatePairingInvite(source.invite, { expectedRole: 'source' }).role, 'source')
  assert.throws(
    () => validatePairingInvite(target.invite, { expectedRole: 'source' }),
    error => error instanceof PairingError && error.code === 'pairing_role_mismatch',
  )
  assert.throws(
    () => validatePairingInvite({ ...target.invite, publicKey: 'not-a-key' }),
    error => error instanceof PairingError && error.code === 'pairing_public_key_invalid',
  )
  assert.throws(
    () => validatePairingInvite({ ...target.invite, pairingPort: 70000 }),
    error => error instanceof PairingError && error.code === 'pairing_port_invalid',
  )
  assert.throws(
    () => validatePairingInvite({ ...target.invite, ttlMs: 300_001 }),
    error => error instanceof PairingError && error.code === 'pairing_ttl_invalid',
  )
  assert.throws(
    () => validatePairingInvite({ ...source.invite, pairingPort: 43173 }),
    error => error instanceof PairingError && error.code === 'pairing_port_invalid',
  )
  assert.throws(
    () => derivePairingMaterial({
      sourceInvite: target.invite,
      targetInvite: target.invite,
      role: 'source',
      privateKey: source.privateKey,
    }),
    error => error instanceof PairingError && error.code === 'pairing_role_mismatch',
  )
})

test('base32 short-authentication encoding follows the unpadded RFC 4648 alphabet', () => {
  assert.equal(encodePairingBase32(Buffer.from('foo')), 'MZXW6')
  assert.equal(encodePairingBase32(Buffer.from('foobar')), 'MZXW6YTBOI')
  assert.throws(() => encodePairingBase32('not-a-buffer'), /Buffer/)
})

test('historical terminals bind their role state into invites, transcripts and derived keys', () => {
  const historicalSource = createPairingSession({
    role: 'source',
    displayName: 'Historical source',
    ttlMs: 60_000,
    now: FIXED_NOW,
    terminalKind: 'historical',
    roleState: { state: 'active', owner: 'source', generation: 3 },
  })
  const newTarget = createPairingSession({
    role: 'target',
    displayName: 'New target',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
    now: FIXED_NOW,
  })
  assert.equal(historicalSource.invite.terminalKind, 'historical')
  assert.deepEqual(historicalSource.invite.roleState, { state: 'active', owner: 'source', generation: 3 })
  assert.equal(newTarget.invite.terminalKind, 'new')
  assert.equal(newTarget.invite.roleState, null)
  const transcript = canonicalPairingTranscript(historicalSource.invite, newTarget.invite)
  assert.match(transcript, /"sourceTerminalKind":"historical"/)
  assert.match(transcript, /"sourceRoleState":\{"state":"active","owner":"source","generation":3\}/)
  assert.match(transcript, /"targetTerminalKind":"new"/)
  assert.match(transcript, /"targetRoleState":null/)

  const sourceMaterial = derivePairingMaterial({
    sourceInvite: historicalSource.invite,
    targetInvite: newTarget.invite,
    role: 'source',
    privateKey: historicalSource.privateKey,
  })
  const targetMaterial = derivePairingMaterial({
    sourceInvite: historicalSource.invite,
    targetInvite: newTarget.invite,
    role: 'target',
    privateKey: newTarget.privateKey,
  })
  assert.deepEqual(sourceMaterial.linkKey, targetMaterial.linkKey)
  assert.equal(sourceMaterial.verificationCode, targetMaterial.verificationCode)

  assert.throws(
    () => createPairingSession({
      role: 'source',
      displayName: 'Bad historical',
      ttlMs: 60_000,
      terminalKind: 'historical',
    }),
    error => error instanceof PairingError && error.code === 'pairing_role_state_invalid',
  )
  assert.throws(
    () => validatePairingInvite({
      ...historicalSource.invite,
      roleState: { state: 'active', owner: 'target', generation: 3 },
    }),
    error => error instanceof PairingError && error.code === 'pairing_role_state_invalid',
  )
  assert.throws(
    () => validatePairingInvite({ ...newTarget.invite, roleState: { state: 'standby', owner: 'source', generation: 1 } }),
    error => error instanceof PairingError && error.code === 'pairing_role_state_invalid',
  )
})
