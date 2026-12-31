import dgram from 'node:dgram'
import os from 'node:os'
import { PAIRING_BROADCAST_PORT, validatePairingInvite } from './pairing-protocol.js'

export const PAIRING_MAX_UDP_PACKET_BYTES = 4096

function ipv4ToInteger(address) {
  if (typeof address !== 'string') return null
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const number = Number(part)
    if (number < 0 || number > 255) return null
    value = ((value << 8) >>> 0) | number
  }
  return value >>> 0
}

function integerToIpv4(value) {
  return [24, 16, 8, 0].map(shift => String((value >>> shift) & 255)).join('.')
}

/**
 * Discovery must not leak outside the local network. Only RFC1918, link-local
 * and RFC6598 (CGNAT) IPv4 ranges are accepted.
 */
export function isPrivateIPv4(address) {
  const value = ipv4ToInteger(address)
  if (value === null) return false
  const first = (value >>> 24) & 255
  const second = (value >>> 16) & 255
  if (first === 10) return true
  if (first === 172 && second >= 16 && second <= 31) return true
  if (first === 192 && second === 168) return true
  if (first === 169 && second === 254) return true
  if (first === 100 && second >= 64 && second <= 127) return true
  return false
}

export function getPrivateBroadcastTargets(networkInterfaces = os.networkInterfaces()) {
  const targets = new Set()
  for (const entries of Object.values(networkInterfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal) continue
      if (entry.family !== 'IPv4' && entry.family !== 4) continue
      if (!isPrivateIPv4(entry.address)) continue
      const address = ipv4ToInteger(entry.address)
      const mask = ipv4ToInteger(entry.netmask)
      if (address === null || mask === null || mask === 0xffffffff) continue
      const broadcast = (address | (~mask >>> 0)) >>> 0
      if (broadcast === address) continue
      targets.add(integerToIpv4(broadcast))
    }
  }
  return [...targets].sort()
}

export function encodePairingInvitePacket(invite) {
  const normalized = validatePairingInvite(invite)
  const payload = Buffer.from(JSON.stringify(normalized), 'utf8')
  if (payload.length > PAIRING_MAX_UDP_PACKET_BYTES) {
    throw new Error('pairing invite packet too large')
  }
  return payload
}

export function decodePairingInvitePacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > PAIRING_MAX_UDP_PACKET_BYTES) {
    return null
  }
  try {
    const parsed = JSON.parse(buffer.toString('utf8'))
    return validatePairingInvite(parsed)
  } catch {
    return null
  }
}

function normalizeObservedAddress(address) {
  if (typeof address !== 'string') return null
  if (address.startsWith('::ffff:')) return address.slice('::ffff:'.length)
  return address
}

/**
 * UDP discovery transport. Invites contain only ephemeral public material and
 * identity labels; the derived link key is never sent over this socket.
 */
export function createUdpPairingTransport({
  port = PAIRING_BROADCAST_PORT,
  bindAddress = '0.0.0.0',
  broadcastTargets = null,
  destinationPort = null,
  onError = null,
} = {}) {
  let socket = null
  let running = false
  let boundPort = null
  let receiveHandler = null
  let targetsResolver = null
  let targetPort = destinationPort
  const reportError = error => {
    if (typeof onError === 'function') {
      try { onError(error) } catch {}
    }
  }

  function resolveTargets() {
    if (!targetsResolver) return []
    try {
      const value = targetsResolver()
      return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : []
    } catch (error) {
      reportError(error)
      return []
    }
  }

  return {
    async start(onInvite) {
      if (running) return boundPort
      receiveHandler = onInvite
      targetsResolver = typeof broadcastTargets === 'function'
        ? broadcastTargets
        : () => (broadcastTargets ?? getPrivateBroadcastTargets())
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      await new Promise((resolve, reject) => {
        let settled = false
        const onStartupError = error => {
          if (settled) return
          settled = true
          try { socket?.close() } catch {}
          reject(error)
        }
        socket.once('error', onStartupError)
        socket.bind(port, bindAddress, () => {
          if (settled) return
          settled = true
          socket.off('error', onStartupError)
          resolve()
        })
      })
      try {
        socket.setBroadcast(true)
      } catch (error) {
        reportError(error)
      }
      boundPort = socket.address().port
      if (targetPort === null) targetPort = boundPort
      running = true
      socket.on('error', reportError)
      socket.on('message', (message, rinfo) => {
        const invite = decodePairingInvitePacket(message)
        if (!invite || typeof receiveHandler !== 'function') return
        receiveHandler({ invite, address: normalizeObservedAddress(rinfo.address) })
      })
      return boundPort
    },

    async broadcast(invite) {
      if (!running || !socket) return { sent: 0, targets: [] }
      const packet = encodePairingInvitePacket(invite)
      const targets = resolveTargets()
      for (const target of targets) {
        socket.send(packet, 0, packet.length, targetPort, target, error => {
          if (error) reportError(error)
        })
      }
      return { sent: targets.length, targets }
    },

    async stop() {
      if (!running || !socket) {
        running = false
        return
      }
      running = false
      receiveHandler = null
      const closing = socket
      socket = null
      await new Promise(resolve => {
        try {
          closing.close(() => resolve())
        } catch {
          resolve()
        }
      })
    },

    address() {
      return { port: boundPort, address: bindAddress }
    },
  }
}
