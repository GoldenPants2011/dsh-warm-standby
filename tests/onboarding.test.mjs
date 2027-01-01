import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createOnboardingService } from '../src/onboarding.js'
import {
  createPairingSession,
  derivePairingMaterial,
  sealPairingPayload,
} from '../src/pairing-protocol.js'
import {
  pairingKeyFilePath,
  readSetupConfig,
  writePairingSetupConfig,
} from '../src/setup-config.js'

function createMemoryNetwork() {
  const transports = new Set()
  const factory = () => {
    let active = false
    let onInvite = null
    const transport = {
      async start(handler) {
        active = true
        onInvite = handler
        transports.add(transport)
      },
      async broadcast(invite) {
        let sent = 0
        for (const peer of transports) {
          if (peer === transport || !peer.active) continue
          sent += 1
          queueMicrotask(() => {
            if (peer.active) peer.onInvite?.({ invite, address: '127.0.0.1' })
          })
        }
        return { sent, targets: sent > 0 ? ['memory'] : [] }
      },
      async stop() {
        active = false
        onInvite = null
        transports.delete(transport)
      },
      get active() { return active },
      get onInvite() { return onInvite },
    }
    return transport
  }
  return { factory }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`condition was not met in time${lastError ? `: ${lastError.message}` : ''}`)
}

async function api(baseUrl, route, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(route, baseUrl), {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let payload = null
  try { payload = await response.json() } catch {}
  return { status: response.status, payload }
}

async function getState(instance) {
  const result = await api(instance.baseUrl, '/api/onboarding/state')
  assert.equal(result.status, 200)
  return result.payload.state
}

async function makeService(t, network, role, displayName, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `dsh-warm-standby-onboarding-${role}-`))
  const stateDir = path.join(root, 'state')
  const pairedEvents = []
  const serviceOverrides = overrides
  const service = await createOnboardingService({
    stateDir,
    defaults: {
      displayName,
      dshHome: path.join(root, 'dsh-home'),
      profile: 'desktop',
      dshExecutable: null,
      executableDetected: false,
    },
    discoveryTransportFactory: network.factory,
    checkPrivateLan: false,
    localHost: '127.0.0.1',
    pairingHost: '127.0.0.1',
    pairingPort: 0,
    heartbeatMs: 20,
    candidateTtlMs: 250,
    broadcastTtlMs: 3000,
    confirmTtlMs: 1000,
    sourcePollMs: 20,
    networkTimeoutMs: 1500,
    onPaired: async config => { pairedEvents.push(config) },
    ...serviceOverrides,
  })
  const baseUrl = await service.listen()
  t.after(async () => {
    await service.stop()
    await rm(root, { recursive: true, force: true })
  })
  return { service, baseUrl, root, stateDir, pairedEvents }
}

async function startPairServices(t, network, { sourceOverrides = {}, targetOverrides = {}, targetCount = 1 } = {}) {
  const source = await makeService(t, network, 'source', 'Source workstation', sourceOverrides)
  const targets = []
  for (let index = 0; index < targetCount; index += 1) {
    targets.push(await makeService(t, network, 'target', targetCount > 1 ? `Target workstation ${index + 1}` : 'Target workstation', targetOverrides))
  }
  return { source, targets }
}

async function startDiscovery(instance, role, displayName, extra = {}) {
  const before = await getState(instance)
  if (!before.localPathsConfigured && before.localPaths?.entries?.length) {
    const paths = Object.fromEntries(before.localPaths.entries.map(entry => [entry.key, entry.path]))
    const saved = await api(instance.baseUrl, '/api/onboarding/paths', { method: 'POST', body: { paths } })
    assert.equal(saved.status, 200, JSON.stringify(saved.payload))
  }
  const result = await api(instance.baseUrl, '/api/onboarding/start', {
    method: 'POST',
    body: {
      role,
      displayName,
      ...(role === 'source' ? { profile: 'desktop' } : {}),
      ...extra,
    },
  })
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  return result.payload.state
}

async function discoverPair(t, network, options = {}) {
  const { source, targets } = await startPairServices(t, network, options)
  for (const target of targets) {
    await startDiscovery(target, 'target', target.service.getState().defaults.displayName)
  }
  await startDiscovery(source, 'source', 'Source workstation')
  await waitFor(async () => (await getState(source)).candidates.length >= targets.length)
  for (const target of targets) {
    await waitFor(async () => (await getState(target)).candidates.some(candidate => candidate.role === 'source'))
  }
  const sourceState = await getState(source)
  const targetCandidates = sourceState.candidates.filter(candidate => candidate.role === 'target')
  assert.equal(targetCandidates.length, targets.length)
  return { source, targets, sourceState, targetCandidates }
}

async function requestFromSource(source, targetCandidate) {
  const result = await api(source.baseUrl, '/api/onboarding/request', {
    method: 'POST',
    body: { targetSessionId: targetCandidate.sessionId },
  })
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  return result.payload.state
}

test('two terminals pair after mutual confirmation and exchange no long-term key in the broadcast', async t => {
  const network = createMemoryNetwork()
  const { source, targets, targetCandidates } = await discoverPair(t, network)
  const [target] = targets
  const targetCandidate = targetCandidates[0]
  assert.equal(targetCandidate.compatible, true)
  assert.equal(targetCandidate.address, '127.0.0.1')
  assert.equal(targetCandidate.pairingPort > 0, true)

  const sourceAfterRequest = await requestFromSource(source, targetCandidate)
  assert.equal(sourceAfterRequest.discovery.active, false)
  assert.equal(sourceAfterRequest.pairing.stage, 'waiting')
  assert.match(sourceAfterRequest.pairing.verificationCode, /^[A-Z2-7]{4}-[A-Z2-7]{4}$/)
  const verificationCode = sourceAfterRequest.pairing.verificationCode
  const sourceInviteSerialized = JSON.stringify(sourceAfterRequest.candidates)
  assert.equal(sourceInviteSerialized.includes('linkKey'), false)

  const targetRequest = await waitFor(async () => (await getState(target)).incomingRequests[0])
  assert.equal(targetRequest.source.displayName, 'Source workstation')
  assert.equal(targetRequest.source.address, '127.0.0.1')
  assert.equal(targetRequest.verificationCode, verificationCode)
  assert.equal(targetRequest.status, 'pending')

  const accepted = await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: targetRequest.requestId },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload))
  assert.equal(accepted.payload.state.acceptedRequestId, targetRequest.requestId)
  assert.equal(accepted.payload.state.discovery.active, false)

  const sourceAccepted = await waitFor(async () => {
    const state = await getState(source)
    return state.pairing?.stage === 'accepted' ? state : null
  })
  assert.equal(sourceAccepted.pairing.verificationCode, verificationCode)

  // A proof made with a different session must not be accepted as the final commit.
  const strangerSource = createPairingSession({
    role: 'source',
    displayName: 'Stranger source',
    ttlMs: 60_000,
  })
  const strangerTarget = createPairingSession({
    role: 'target',
    displayName: 'Stranger target',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
  })
  const strangerMaterial = derivePairingMaterial({
    sourceInvite: strangerSource.invite,
    targetInvite: strangerTarget.invite,
    role: 'source',
    privateKey: strangerSource.privateKey,
  })
  const bogusProof = sealPairingPayload({
    sessionKey: strangerMaterial.sessionKey,
    transcriptHash: strangerMaterial.transcriptHash,
    purpose: 'commit',
    context: targetRequest.requestId,
    payload: {
      type: 'pairing-commit',
      requestId: targetRequest.requestId,
      sourceSessionId: strangerSource.invite.sessionId,
      targetSessionId: strangerTarget.invite.sessionId,
      linkKeyFingerprint: randomBytes(8).toString('hex'),
    },
  })
  const tamperedResponse = await fetch(`http://127.0.0.1:${targetCandidate.pairingPort}/api/pair/commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: targetRequest.requestId, proof: bogusProof }),
  })
  assert.equal(tamperedResponse.status, 400)
  const tamperedBody = await tamperedResponse.json()
  assert.equal(tamperedBody.error, 'pairing_message_invalid')
  assert.equal((await getState(target)).paired, false)
  assert.equal(await readSetupConfig(target.stateDir), null)

  const confirmed = await api(source.baseUrl, '/api/onboarding/confirm', { method: 'POST', body: {} })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload))
  assert.equal(confirmed.payload.state.paired, true)
  assert.equal(confirmed.payload.state.setup.role, 'source')
  assert.equal(confirmed.payload.state.redirectTo, null)
  const targetPaired = await waitFor(async () => {
    const state = await getState(target)
    return state.paired ? state : null
  })
  assert.equal(targetPaired.setup.role, 'target')
  assert.equal(targetPaired.acceptedRequestId, null)

  await waitFor(async () => source.pairedEvents.length === 1 && target.pairedEvents.length === 1)
  const sourceConfig = await readSetupConfig(source.stateDir)
  const targetConfig = await readSetupConfig(target.stateDir)
  assert.equal(sourceConfig.role, 'source')
  assert.equal(targetConfig.role, 'target')
  assert.equal(sourceConfig.peerUrl, 'http://127.0.0.1:43170')
  assert.equal(sourceConfig.peer.displayName, 'Target workstation')
  assert.equal(sourceConfig.peer.address, '127.0.0.1')
  assert.equal(targetConfig.peer.displayName, 'Source workstation')
  assert.equal(targetConfig.peer.address, '127.0.0.1')
  assert.equal(targetConfig.linkPort, 43170)
  assert.equal(targetConfig.peerUrl, 'http://127.0.0.1:43170')
  assert.equal(sourceConfig.peerUrl, 'http://127.0.0.1:43170')
  assert.equal(sourceConfig.linkPort, 43170)
  assert.equal(targetConfig.uiPort, 43160)
  assert.deepEqual(source.pairedEvents[0], sourceConfig)
  assert.deepEqual(target.pairedEvents[0], targetConfig)

  const sourceKey = (await readFile(pairingKeyFilePath(source.stateDir), 'utf8')).trim()
  const targetKey = (await readFile(pairingKeyFilePath(target.stateDir), 'utf8')).trim()
  assert.equal(sourceKey, targetKey)
  assert.equal(Buffer.from(sourceKey, 'base64url').length, 32)
  const sourceRelation = JSON.parse(await readFile(path.join(source.stateDir, 'relationship.json'), 'utf8'))
  const targetRelation = JSON.parse(await readFile(path.join(target.stateDir, 'relationship.json'), 'utf8'))
  assert.equal(sourceRelation.nodeId, 'source')
  assert.equal(sourceRelation.activeNodeId, 'source')
  assert.equal(sourceRelation.epoch, 1)
  assert.equal(sourceRelation.handover, null)
  assert.equal(targetRelation.nodeId, 'target')
  assert.equal(targetRelation.activeNodeId, 'source')
  assert.equal(targetRelation.epoch, 1)
  assert.equal(sourceRelation.relationshipId, targetRelation.relationshipId)
  const serializedState = JSON.stringify(await getState(source))
  assert.equal(serializedState.includes(sourceKey), false)
  assert.equal(serializedState.includes('privateKey'), false)
})

test('source pairing stores a DSH executable for launching while DSH is stopped', async t => {
  const network = createMemoryNetwork()
  const { source, targets } = await startPairServices(t, network)
  const [target] = targets
  const executable = path.join(source.root, 'DeepSeek Harness.exe')
  await startDiscovery(target, 'target', 'Target workstation')
  await startDiscovery(source, 'source', 'Source workstation', { dshExecutable: executable })
  const discovered = await waitFor(async () => {
    const state = await getState(source)
    return state.candidates.some(candidate => candidate.role === 'target') ? state : null
  })
  assert.equal(discovered.local.dshExecutable, path.resolve(executable))
  const candidate = discovered.candidates.find(item => item.role === 'target')
  await requestFromSource(source, candidate)
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  const accepted = await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload))
  await waitFor(async () => (await getState(source)).pairing?.stage === 'accepted')
  const confirmed = await api(source.baseUrl, '/api/onboarding/confirm', { method: 'POST', body: {} })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload))
  const config = await readSetupConfig(source.stateDir)
  assert.equal(config.dshExecutable, path.resolve(executable))
})

test('multiple target invitations are listed separately and role-incompatible candidates are marked', async t => {
  const network = createMemoryNetwork()
  const { source, targets, sourceState, targetCandidates } = await discoverPair(t, network, {
    targetCount: 2,
  })
  const sourceCandidates = sourceState.candidates
  assert.equal(new Set(targetCandidates.map(candidate => candidate.sessionId)).size, 2)
  assert.equal(new Set(sourceCandidates.map(candidate => candidate.sessionId)).size, 2)
  const labels = targetCandidates.map(candidate => candidate.displayName).sort()
  assert.deepEqual(labels, ['Target workstation 1', 'Target workstation 2'])
  for (const target of targets) {
    const state = await getState(target)
    const sourceCandidate = state.candidates.find(candidate => candidate.role === 'source')
    assert.ok(sourceCandidate)
    assert.equal(sourceCandidate.compatible, true)
    const sameRole = state.candidates.find(candidate => candidate.role === 'target')
    assert.ok(sameRole)
    assert.equal(sameRole.compatible, false)
  }
  assert.equal(targetCandidates.every(candidate => candidate.compatible === true), true)
})

test('broadcast expires after its configured window and can be started again manually', async t => {
  const network = createMemoryNetwork()
  const source = await makeService(t, network, 'source', 'Short source', {
    broadcastTtlMs: 140,
    candidateTtlMs: 120,
    heartbeatMs: 20,
  })
  await startDiscovery(source, 'source', 'Short source')
  const active = await getState(source)
  assert.equal(active.discovery.active, true)
  assert.ok(active.discovery.remainingMs > 0)
  const expired = await waitFor(async () => {
    const state = await getState(source)
    return state.discovery.active === false ? state : null
  }, { timeoutMs: 3000 })
  assert.equal(expired.candidates.length, 0)
  assert.equal(expired.notice.code, 'pairing_broadcast_stopped')
  const restarted = await startDiscovery(source, 'source', 'Short source')
  assert.equal(restarted.discovery.active, true)
  await waitFor(async () => (await getState(source)).candidates.length === 0 && (await getState(source)).notice === null)
})

test('unconfirmed pairing expires, clears the source request and leaves no setup behind', async t => {
  const network = createMemoryNetwork()
  const { source, targets, targetCandidates } = await discoverPair(t, network, {
    targetOverrides: { confirmTtlMs: 120 },
    sourceOverrides: { confirmTtlMs: 120 },
  })
  const [target] = targets
  await requestFromSource(source, targetCandidates[0])
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  const accepted = await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload))
  await waitFor(async () => (await getState(source)).pairing?.stage === 'accepted')
  const expired = await waitFor(async () => {
    const state = await getState(source)
    return state.pairing === null && state.notice ? state : null
  }, { timeoutMs: 4000 })
  assert.equal(expired.notice.code, 'pairing_expired')
  assert.equal((await getState(source)).paired, false)
  assert.equal((await getState(target)).incomingRequests.length, 0)
  assert.equal((await getState(target)).paired, false)
  assert.equal(await readSetupConfig(target.stateDir), null)
  assert.equal(await readSetupConfig(source.stateDir), null)
})

test('the target can reject a request and the source returns to an idle pairing state', async t => {
  const network = createMemoryNetwork()
  const { source, targets, targetCandidates } = await discoverPair(t, network)
  const [target] = targets
  await requestFromSource(source, targetCandidates[0])
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  const rejected = await api(target.baseUrl, '/api/onboarding/reject', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.payload))
  assert.equal(rejected.payload.state.incomingRequests.length, 0)
  const sourceAfterReject = await waitFor(async () => {
    const state = await getState(source)
    return state.pairing === null && state.notice ? state : null
  }, { timeoutMs: 3000 })
  assert.equal(sourceAfterReject.notice.code, 'pairing_rejected')
  assert.equal(sourceAfterReject.paired, false)
  assert.equal((await getState(target)).paired, false)
})

test('a source can cancel a request after the target accepted but before the final commit', async t => {
  const network = createMemoryNetwork()
  const { source, targets, targetCandidates } = await discoverPair(t, network)
  const [target] = targets
  await requestFromSource(source, targetCandidates[0])
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  await waitFor(async () => (await getState(source)).pairing?.stage === 'accepted')
  const cancelled = await api(source.baseUrl, '/api/onboarding/cancel', { method: 'POST', body: {} })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.payload))
  assert.equal(cancelled.payload.state.pairing, null)
  assert.equal(cancelled.payload.state.notice.code, 'pairing_cancelled')
  await waitFor(async () => (await getState(target)).incomingRequests.length === 0, { timeoutMs: 3000 })
  assert.equal((await getState(target)).paired, false)
  assert.equal(await readSetupConfig(source.stateDir), null)
  assert.equal(await readSetupConfig(target.stateDir), null)
})


test('pairing requires local cache paths to be saved before broadcasting', async t => {
  const network = createMemoryNetwork()
  const source = await makeService(t, network, 'source', 'Source workstation')
  const refused = await api(source.baseUrl, '/api/onboarding/start', {
    method: 'POST',
    body: { role: 'source', displayName: 'Source workstation', profile: 'desktop' },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.payload.error, 'pairing_local_paths_required')

  const state = await getState(source)
  assert.equal(state.localPathsConfigured, false)
  const paths = Object.fromEntries(state.localPaths.entries.map(entry => [entry.key, entry.path]))
  const saved = await api(source.baseUrl, '/api/onboarding/paths', { method: 'POST', body: { paths } })
  assert.equal(saved.status, 200, JSON.stringify(saved.payload))
  assert.equal(saved.payload.state.localPathsConfigured, true)

  const started = await api(source.baseUrl, '/api/onboarding/start', {
    method: 'POST',
    body: { role: 'source', displayName: 'Source workstation', profile: 'desktop' },
  })
  assert.equal(started.status, 200, JSON.stringify(started.payload))
  assert.equal(started.payload.state.discovery.active, true)
})

test('pairing refuses a state directory that already has a relationship', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-onboarding-existing-'))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'relationship.json'), JSON.stringify({
    schema: 'dsh-warm-standby/relationship@1',
    nodeId: 'source',
    relationshipId: 'pair-1',
    activeNodeId: 'source',
    epoch: 1,
    handover: null,
    updatedAt: new Date().toISOString(),
  }), 'utf8')
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(
    () => createOnboardingService({
      stateDir,
      mode: 'new',
      defaults: { displayName: 'Existing node', dshHome: path.join(root, 'dsh-home'), profile: 'desktop' },
      discoveryTransportFactory: () => { throw new Error('must not start discovery') },
      checkPrivateLan: false,
      localHost: '127.0.0.1',
      pairingHost: '127.0.0.1',
      pairingPort: 0,
    }),
    error => error.code === 'pairing_existing_relationship',
  )
})

test('re-pair mode is refused while an existing relationship is present', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-onboarding-repair-'))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(
    () => createOnboardingService({
      stateDir,
      mode: 're-pair',
      defaults: { displayName: 'Existing node', dshHome: path.join(root, 'dsh-home'), profile: 'desktop' },
      discoveryTransportFactory: () => { throw new Error('must not start discovery') },
      checkPrivateLan: false,
      localHost: '127.0.0.1',
      pairingHost: '127.0.0.1',
      pairingPort: 0,
    }),
    error => error.code === 'pairing_existing_relationship',
  )
})
