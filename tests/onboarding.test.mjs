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
  const { initialRoleState = null, ...serviceOverrides } = overrides
  if (initialRoleState) {
    await mkdir(stateDir, { recursive: true })
    await writeFile(path.join(stateDir, 'role-state.json'), JSON.stringify({
      schema: 'dsh-warm-standby/role-state@1',
      localRole: role,
      owner: initialRoleState.owner,
      generation: initialRoleState.generation,
      state: initialRoleState.state,
      activationId: initialRoleState.activationId ?? null,
      updatedAt: '2027-01-01T00:00:00.000Z',
    }, null, 2), 'utf8')
  }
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

async function readRoleState(instance) {
  return JSON.parse(await readFile(path.join(instance.stateDir, 'role-state.json'), 'utf8'))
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
  assert.deepEqual(source.pairedEvents[0], sourceConfig)
  assert.deepEqual(target.pairedEvents[0], targetConfig)

  const sourceKey = (await readFile(pairingKeyFilePath(source.stateDir), 'utf8')).trim()
  const targetKey = (await readFile(pairingKeyFilePath(target.stateDir), 'utf8')).trim()
  assert.equal(sourceKey, targetKey)
  assert.equal(Buffer.from(sourceKey, 'base64url').length, 32)
  const sourceRole = await readRoleState(source)
  const targetRole = await readRoleState(target)
  assert.equal(sourceRole.localRole, 'source')
  assert.equal(sourceRole.state, 'active')
  assert.equal(sourceRole.owner, 'source')
  assert.equal(sourceRole.generation, 1)
  assert.equal(targetRole.localRole, 'target')
  assert.equal(targetRole.state, 'standby')
  assert.equal(targetRole.owner, 'source')
  assert.equal(targetRole.generation, 1)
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

test('a historical active source seeds a new target with generation 3 without rewriting its own role state', async t => {
  const network = createMemoryNetwork()
  const sourceHistory = { state: 'active', owner: 'source', generation: 3 }
  const { source, targets, targetCandidates } = await discoverPair(t, network, {
    sourceOverrides: { mode: 're-pair', initialRoleState: sourceHistory },
  })
  const [target] = targets
  const sourceRoleBefore = await readRoleState(source)
  const sourceState = await getState(source)
  assert.equal(sourceState.terminal.kind, 'historical')
  assert.equal(sourceState.terminal.fixedRole, 'source')
  assert.deepEqual(sourceState.terminal.roleState, sourceHistory)
  assert.equal(sourceState.local.role, 'source')
  assert.equal(targetCandidates[0].terminalKind, 'new')
  assert.equal(targetCandidates[0].compatible, true)

  await requestFromSource(source, targetCandidates[0])
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  assert.equal(request.source.terminalKind, 'historical')
  assert.deepEqual(request.source.roleState, sourceHistory)

  const accepted = await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload))
  await waitFor(async () => (await getState(source)).pairing?.stage === 'accepted')
  const confirmed = await api(source.baseUrl, '/api/onboarding/confirm', { method: 'POST', body: {} })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload))
  assert.equal(confirmed.payload.state.paired, true)
  await waitFor(async () => (await getState(target)).paired === true)

  assert.deepEqual(await readRoleState(source), sourceRoleBefore)
  const targetRole = await readRoleState(target)
  assert.equal(targetRole.localRole, 'target')
  assert.equal(targetRole.state, 'standby')
  assert.equal(targetRole.owner, 'source')
  assert.equal(targetRole.generation, 3)
  const sourceConfig = await readSetupConfig(source.stateDir)
  const targetConfig = await readSetupConfig(target.stateDir)
  assert.equal(sourceConfig.role, 'source')
  assert.equal(targetConfig.role, 'target')
  assert.equal(targetConfig.peer.displayName, 'Source workstation')
  assert.equal(sourceConfig.peer.displayName, 'Target workstation')
})

test('a new source adopts the generation of a historical standby target without rewriting the target role state', async t => {
  const network = createMemoryNetwork()
  const targetHistory = { state: 'standby', owner: 'source', generation: 2 }
  const { source, targets, targetCandidates } = await discoverPair(t, network, {
    targetOverrides: { mode: 're-pair', initialRoleState: targetHistory },
  })
  const [target] = targets
  const targetRoleBefore = await readRoleState(target)
  const targetState = await getState(target)
  assert.equal(targetState.terminal.kind, 'historical')
  assert.equal(targetState.terminal.fixedRole, 'target')
  assert.deepEqual(targetState.terminal.roleState, targetHistory)
  assert.equal(targetCandidates[0].terminalKind, 'historical')
  assert.deepEqual(targetCandidates[0].roleState, targetHistory)
  assert.equal(targetCandidates[0].compatible, true)
  const sourceState = await getState(source)
  assert.equal(sourceState.terminal.kind, 'new')

  await requestFromSource(source, targetCandidates[0])
  const request = await waitFor(async () => (await getState(target)).incomingRequests[0])
  assert.equal(request.source.terminalKind, 'new')
  assert.equal(request.source.roleState, null)
  const accepted = await api(target.baseUrl, '/api/onboarding/accept', {
    method: 'POST',
    body: { requestId: request.requestId },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload))
  await waitFor(async () => (await getState(source)).pairing?.stage === 'accepted')
  const confirmed = await api(source.baseUrl, '/api/onboarding/confirm', { method: 'POST', body: {} })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload))
  await waitFor(async () => (await getState(target)).paired === true)

  const sourceRole = await readRoleState(source)
  assert.equal(sourceRole.localRole, 'source')
  assert.equal(sourceRole.state, 'active')
  assert.equal(sourceRole.owner, 'source')
  assert.equal(sourceRole.generation, 2)
  assert.deepEqual(await readRoleState(target), targetRoleBefore)
  assert.equal((await readSetupConfig(source.stateDir)).peer.displayName, 'Target workstation')
  assert.equal((await readSetupConfig(target.stateDir)).peer.displayName, 'Source workstation')
})

test('a new target is not allowed to pair with a fenced historical source', async t => {
  const network = createMemoryNetwork()
  const { source, targets, targetCandidates } = await discoverPair(t, network, {
    sourceOverrides: {
      mode: 're-pair',
      initialRoleState: { state: 'fenced', owner: 'source', generation: 3 },
    },
  })
  const [target] = targets
  const candidate = targetCandidates[0]
  assert.equal(candidate.compatible, false)
  assert.ok(candidate.compatibility.blockers.some(item => item.code === 'pairing_historical_source_not_active'))
  const refused = await api(source.baseUrl, '/api/onboarding/request', {
    method: 'POST',
    body: { targetSessionId: candidate.sessionId },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.payload.error, 'pairing_not_compatible')
  assert.equal((await getState(target)).incomingRequests.length, 0)
  assert.equal(await readSetupConfig(source.stateDir), null)
  assert.equal(await readSetupConfig(target.stateDir), null)
})

test('re-pair mode requires a valid historical role state and new mode refuses an existing one', async t => {
  const network = createMemoryNetwork()
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-history-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const base = {
    stateDir,
    defaults: {
      displayName: 'Guard fixture',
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
  }
  await assert.rejects(
    () => createOnboardingService({ ...base, mode: 're-pair' }),
    error => error.code === 'pairing_history_role_state_missing',
  )
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'role-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    owner: 'source',
    generation: 3,
    state: 'active',
    activationId: null,
    updatedAt: '2027-01-01T00:00:00.000Z',
  }), 'utf8')
  await assert.rejects(
    () => createOnboardingService({ ...base, mode: 'new' }),
    error => error.code === 'pairing_existing_role_state',
  )
})

test('re-pair mode accepts an existing pairing configuration without overwriting it before a new pairing completes', async t => {
  const network = createMemoryNetwork()
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-history-setup-'))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'role-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/role-state@1',
    localRole: 'source',
    owner: 'source',
    generation: 3,
    state: 'active',
    activationId: null,
    updatedAt: '2027-01-01T00:00:00.000Z',
  }), 'utf8')
  const existingConfig = await writePairingSetupConfig({
    stateDir,
    role: 'source',
    linkKey: randomBytes(32),
    targetInvite: { linkPort: 43170 },
    peer: {
      role: 'target',
      displayName: 'Old target',
      deviceId: 'old-target',
      address: '127.0.0.1',
      linkPort: 43170,
    },
    settings: {
      displayName: 'Historical source',
      deviceId: 'historical-source',
      dshHome: path.join(root, 'historical-dsh'),
      profile: 'work',
    },
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  const service = await createOnboardingService({
    stateDir,
    mode: 're-pair',
    defaults: {
      displayName: 'Ignored default',
      dshHome: path.join(root, 'default-dsh'),
      profile: 'desktop',
      dshExecutable: null,
      executableDetected: false,
    },
    discoveryTransportFactory: network.factory,
    checkPrivateLan: false,
    localHost: '127.0.0.1',
    pairingHost: '127.0.0.1',
    pairingPort: 0,
  })
  t.after(async () => {
    await service.stop()
    await rm(root, { recursive: true, force: true })
  })
  const baseUrl = await service.listen()
  const state = await getState({ baseUrl })
  assert.equal(state.terminal.kind, 'historical')
  assert.equal(state.terminal.fixedRole, 'source')
  assert.equal(state.terminal.existingSetup, true)
  assert.equal(state.terminal.existingPeer.displayName, 'Old target')
  assert.equal(state.local.displayName, 'Historical source')
  assert.equal(state.local.role, 'source')
  assert.equal(state.local.profile, 'work')
  assert.equal(state.local.dshHome, path.join(root, 'historical-dsh'))
  assert.equal(state.role, null)
  assert.deepEqual(await readSetupConfig(stateDir), existingConfig)
  assert.equal((await getState({ baseUrl })).terminal.roleState.generation, 3)
})
