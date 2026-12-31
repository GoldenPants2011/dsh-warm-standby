import { validatePairingInvite } from './pairing-protocol.js'
import { evaluateRolePair, ROLE_STATE_SCHEMA } from './role-state.js'

const FIXED_TIME = '2000-01-01T00:00:00.000Z'

function blocker(code, message, scope = 'shared') {
  return { code, message, scope }
}

function toRoleState(role, summary) {
  return {
    schema: ROLE_STATE_SCHEMA,
    localRole: role,
    owner: summary.owner,
    generation: summary.generation,
    state: summary.state,
    activationId: null,
    updatedAt: FIXED_TIME,
  }
}

function planEntry(role, invite, seed) {
  return {
    role,
    terminalKind: invite.terminalKind,
    seed,
    finalState: seed ?? invite.roleState,
    unchanged: seed === null,
  }
}

function result({ blockers = [], warnings = [], source, target, sourceSeed = null, targetSeed = null }) {
  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    source: planEntry('source', source, sourceSeed),
    target: planEntry('target', target, targetSeed),
  }
}

/**
 * Decide whether one source and one target may pair, and which role baselines
 * a brand-new terminal must adopt so that the resulting pair remains a single
 * writer. Historical role states are never rewritten by this plan.
 */
export function planPairingRoles({ sourceInvite, targetInvite } = {}) {
  const source = validatePairingInvite(sourceInvite, { expectedRole: 'source' })
  const target = validatePairingInvite(targetInvite, { expectedRole: 'target' })
  const sourceNew = source.terminalKind === 'new'
  const targetNew = target.terminalKind === 'new'
  const warnings = []
  if (!sourceNew || !targetNew) {
    warnings.push(blocker(
      'pairing_replaces_existing_peer',
      '重新配对会替换历史终端现有的连接密钥和对端地址；旧对端将无法继续使用这条连接，请确认它已停止写入或不再使用。',
      'shared',
    ))
  }

  if (sourceNew && targetNew) {
    const sourceSeed = { state: 'active', owner: 'source', generation: 1 }
    const targetSeed = { state: 'standby', owner: 'source', generation: 1 }
    return result({ warnings, source, target, sourceSeed, targetSeed })
  }

  if (!sourceNew && targetNew) {
    if (!(source.roleState.state === 'active' && source.roleState.owner === 'source')) {
      return result({
        blockers: [blocker(
          'pairing_historical_source_not_active',
          '历史源端当前不是活动写者（active/owner=source），不能用全新目标端替换。请先恢复源端的活动写者状态。',
          'source',
        )],
        warnings,
        source,
        target,
      })
    }
    const targetSeed = {
      state: 'standby',
      owner: 'source',
      generation: source.roleState.generation,
    }
    return result({ warnings, source, target, targetSeed })
  }

  if (sourceNew && !targetNew) {
    if (!(target.roleState.state === 'standby' && target.roleState.owner === 'source')) {
      return result({
        blockers: [blocker(
          'pairing_historical_target_not_standby',
          '历史目标端当前不是待命状态（standby/owner=source），不能与全新源端建立配对。',
          'target',
        )],
        warnings,
        source,
        target,
      })
    }
    const sourceSeed = {
      state: 'active',
      owner: 'source',
      generation: target.roleState.generation,
    }
    return result({ warnings, source, target, sourceSeed })
  }

  // Both sides already have role history. They may pair only when their
  // current role states already form a valid single-writer pair.
  if (target.roleState.state === 'activating') {
    return result({
      blockers: [blocker(
        'pairing_transition_unsupported',
        '历史目标端正处于接管过渡状态，请先完成或恢复当前角色后再重新配对。',
        'target',
      )],
      warnings,
      source,
      target,
    })
  }
  const evaluated = evaluateRolePair(
    toRoleState('source', source.roleState),
    toRoleState('target', target.roleState),
  )
  if (!evaluated.ok) {
    return result({ blockers: evaluated.blockers, warnings, source, target })
  }
  return result({ warnings, source, target })
}
