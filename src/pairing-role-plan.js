import { validatePairingInvite } from './pairing-protocol.js'
import { deriveRelationshipId } from './setup-config.js'

function blocker(code, message, scope = 'shared') {
  return { code, message, scope }
}

/**
 * Pairing in the symmetric model always creates one fresh relationship with
 * fixed node identities (A = source, B = target) and node A initially active
 * at epoch 1. Re-pairing an existing relationship is refused: pairing must not
 * silently reinterpret an in-flight handover or reset ownership while either
 * DSH may still be writing.
 */
export function planPairingRoles({ sourceInvite, targetInvite } = {}) {
  const source = validatePairingInvite(sourceInvite, { expectedRole: 'source' })
  const target = validatePairingInvite(targetInvite, { expectedRole: 'target' })
  const blockers = []
  if (source.terminalKind !== 'new' || source.roleState) {
    blockers.push(blocker(
      'pairing_source_existing_relationship',
      '源端节点已经存在配对关系，不能直接重新配对。请先解除配对并停止两端 DSH，再建立新关系。',
      'source',
    ))
  }
  if (target.terminalKind !== 'new' || target.roleState) {
    blockers.push(blocker(
      'pairing_target_existing_relationship',
      '目标节点已经存在配对关系，不能直接重新配对。请先解除配对并停止两端 DSH，再建立新关系。',
      'target',
    ))
  }
  let relationship = null
  if (blockers.length === 0) {
    relationship = {
      relationshipId: deriveRelationshipId(source.deviceId, target.deviceId),
      activeNodeId: 'source',
      epoch: 1,
    }
  }
  return {
    ok: blockers.length === 0,
    blockers,
    warnings: [],
    relationship,
    source: { role: 'source', terminalKind: source.terminalKind, finalState: null, unchanged: true },
    target: { role: 'target', terminalKind: target.terminalKind, finalState: null, unchanged: true },
  }
}
