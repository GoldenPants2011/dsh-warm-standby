import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createUdpPairingTransport,
  decodePairingInvitePacket,
  encodePairingInvitePacket,
  getPrivateBroadcastTargets,
  isPrivateIPv4,
  PAIRING_MAX_UDP_PACKET_BYTES,
} from '../src/pairing-discovery.js'
import { createPairingSession } from '../src/pairing-protocol.js'

test('private LAN broadcast targets are derived only from local private IPv4 interfaces', () => {
  const interfaces = {
    Ethernet: [
      { family: 'IPv4', address: '192.168.1.23', netmask: '255.255.255.0', internal: false },
      { family: 'IPv6', address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', internal: false },
    ],
    Office: [
      { family: 'IPv4', address: '10.12.4.9', netmask: '255.255.0.0', internal: false },
      { family: 'IPv4', address: '100.64.5.9', netmask: '255.255.255.0', internal: false },
      { family: 'IPv4', address: '169.254.10.20', netmask: '255.255.0.0', internal: false },
    ],
    Public: [
      { family: 'IPv4', address: '8.8.8.8', netmask: '255.255.255.0', internal: false },
    ],
    Loopback: [
      { family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true },
    ],
    HostOnly: [
      { family: 'IPv4', address: '192.168.56.1', netmask: '255.255.255.255', internal: false },
    ],
  }
  assert.deepEqual(getPrivateBroadcastTargets(interfaces), [
    '10.12.255.255',
    '100.64.5.255',
    '169.254.255.255',
    '192.168.1.255',
  ])
  assert.equal(isPrivateIPv4('192.168.50.20'), true)
  assert.equal(isPrivateIPv4('172.16.0.1'), true)
  assert.equal(isPrivateIPv4('172.31.255.254'), true)
  assert.equal(isPrivateIPv4('172.32.0.1'), false)
  assert.equal(isPrivateIPv4('8.8.8.8'), false)
  assert.equal(isPrivateIPv4('not-an-ip'), false)
})

test('pairing invite packets round-trip and reject invalid, oversized or malformed packets', () => {
  const target = createPairingSession({
    role: 'target',
    displayName: 'Target workstation',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
  })
  const packet = encodePairingInvitePacket(target.invite)
  assert.ok(packet.length <= PAIRING_MAX_UDP_PACKET_BYTES)
  assert.deepEqual(decodePairingInvitePacket(packet), target.invite)
  const privateKeyEncoded = target.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  assert.equal(JSON.stringify(target.invite).includes(privateKeyEncoded), false)

  assert.equal(decodePairingInvitePacket(Buffer.from('not-json')), null)
  assert.equal(decodePairingInvitePacket(Buffer.from(JSON.stringify({ ...target.invite, v: 99 }))), null)
  assert.equal(decodePairingInvitePacket(Buffer.alloc(PAIRING_MAX_UDP_PACKET_BYTES + 1)), null)
  assert.equal(decodePairingInvitePacket('not-a-buffer'), null)
})

test('UDP discovery transport sends and receives a validated invite on the local loopback', async t => {
  let timer = null
  let resolveInvite = null
  const received = new Promise((resolve, reject) => {
    resolveInvite = resolve
    timer = setTimeout(() => reject(new Error('timed out waiting for pairing invite')), 3000)
    t.after(() => clearTimeout(timer))
  })
  const receiver = createUdpPairingTransport({
    port: 0,
    bindAddress: '127.0.0.1',
    broadcastTargets: [],
  })
  t.after(() => receiver.stop())
  await receiver.start(({ invite, address }) => resolveInvite({ invite, address }))

  const sender = createUdpPairingTransport({
    port: 0,
    bindAddress: '127.0.0.1',
    broadcastTargets: ['127.0.0.1'],
    destinationPort: receiver.address().port,
  })
  t.after(() => sender.stop())
  await sender.start(() => {})

  const target = createPairingSession({
    role: 'target',
    displayName: 'Loopback target',
    pairingPort: 43173,
    linkPort: 43170,
    ttlMs: 60_000,
  })
  const result = await sender.broadcast(target.invite)
  assert.equal(result.sent, 1)
  assert.deepEqual(result.targets, ['127.0.0.1'])
  const message = await received
  clearTimeout(timer)
  assert.deepEqual(message.invite, target.invite)
  assert.equal(message.address, '127.0.0.1')
})
