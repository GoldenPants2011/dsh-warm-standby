import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'

export const RELATIONSHIP_SCHEMA = 'dsh-warm-standby/relationship@1'
export const RELATIONSHIP_FILE = 'relationship.json'
export const NODE_IDS = Object.freeze(['source', 'target'])

export class RelationshipError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'RelationshipError'
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isIsoTime(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function blocker(code, message, scope = 'shared') {
  return { code, message, scope }
}

/** Fixed node identities are paired at setup time and never change with roles. */
export function peerNodeId(nodeId) {
  if (!NODE_IDS.includes(nodeId)) {
    throw new RelationshipError('relationship_invalid_node', `未知的节点身份：${String(nodeId)}`)
  }
  return nodeId === 'source' ? 'target' : 'source'
}

export function isActiveNode(state) {
  return state.activeNodeId === state.nodeId
}

export function createInitialRelationship({
  localNode,
  activeNode = 'source',
  relationshipId = randomUUID(),
  epoch = 1,
  now = new Date(),
} = {}) {
  if (!NODE_IDS.includes(localNode)) {
    throw new RelationshipError('relationship_invalid_node', `未知的节点身份：${String(localNode)}`)
  }
  if (!NODE_IDS.includes(activeNode)) {
    throw new RelationshipError('relationship_invalid_active', `未知的活动节点：${String(activeNode)}`)
  }
  if (!isNonEmptyString(relationshipId)) {
    throw new RelationshipError('relationship_invalid_id', '关系标识不能为空。')
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new RelationshipError('relationship_invalid_epoch', '关系代次无效。')
  }
  return assertValidRelationship({
    schema: RELATIONSHIP_SCHEMA,
    nodeId: localNode,
    relationshipId,
    activeNodeId: activeNode,
    epoch,
    handover: null,
    updatedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
  }, localNode)
}

export function assertValidRelationship(value, expectedNode = null) {
  if (!isObject(value)) {
    throw new RelationshipError('relationship_invalid', '关系状态不是有效对象。')
  }
  if (value.schema !== RELATIONSHIP_SCHEMA) {
    throw new RelationshipError('relationship_schema_mismatch', `关系状态模式版本不受支持：${String(value.schema)}`)
  }
  if (!NODE_IDS.includes(value.nodeId)) {
    throw new RelationshipError('relationship_invalid_node', '关系状态的节点身份无效。')
  }
  if (expectedNode && value.nodeId !== expectedNode) {
    throw new RelationshipError('relationship_node_mismatch', '关系状态与本机节点身份不一致。')
  }
  if (!isNonEmptyString(value.relationshipId)) {
    throw new RelationshipError('relationship_invalid_id', '关系状态缺少有效的关系标识。')
  }
  if (!NODE_IDS.includes(value.activeNodeId)) {
    throw new RelationshipError('relationship_invalid_active', '关系状态的活动节点无效。')
  }
  if (!Number.isInteger(value.epoch) || value.epoch < 1) {
    throw new RelationshipError('relationship_invalid_epoch', '关系状态的代次无效。')
  }
  if (!isIsoTime(value.updatedAt)) {
    throw new RelationshipError('relationship_invalid_time', '关系状态缺少有效的更新时间。')
  }
  const handover = value.handover ?? null
  if (handover !== null) {
    if (!isObject(handover)) {
      throw new RelationshipError('relationship_invalid_handover', '关系状态的切换意图无效。')
    }
    if (handover.phase !== 'promoting') {
      throw new RelationshipError('relationship_invalid_handover', '关系状态的切换阶段无效。')
    }
    if (handover.fromNodeId !== value.activeNodeId || handover.fromNodeId !== value.nodeId) {
      throw new RelationshipError('relationship_invalid_handover', '只有当前活动节点可以持有提升意图。')
    }
    if (handover.toNodeId !== peerNodeId(value.nodeId)) {
      throw new RelationshipError('relationship_invalid_handover', '提升目标必须是固定的对端节点。')
    }
    if (handover.fromEpoch !== value.epoch || handover.toEpoch !== value.epoch + 1) {
      throw new RelationshipError('relationship_invalid_handover', '提升意图的源代次/目标代次无效。')
    }
    if (!isNonEmptyString(handover.id)) {
      throw new RelationshipError('relationship_invalid_handover', '提升意图缺少标识。')
    }
    if (!isIsoTime(handover.startedAt)) {
      throw new RelationshipError('relationship_invalid_handover_time', '提升意图缺少有效时间。')
    }
  }
  return {
    schema: RELATIONSHIP_SCHEMA,
    nodeId: value.nodeId,
    relationshipId: value.relationshipId,
    activeNodeId: value.activeNodeId,
    epoch: value.epoch,
    handover,
    updatedAt: new Date(value.updatedAt).toISOString(),
  }
}

export function relationshipSummary(state) {
  if (!state) return null
  return {
    schema: state.schema ?? RELATIONSHIP_SCHEMA,
    nodeId: state.nodeId ?? null,
    relationshipId: state.relationshipId ?? null,
    activeNodeId: state.activeNodeId ?? null,
    epoch: state.epoch ?? null,
    handover: state.handover ?? null,
    updatedAt: state.updatedAt ?? null,
  }
}

/**
 * Compare two node copies of the same relationship. The only legitimate
 * difference is a planned promotion: the old active node still holds the
 * handover intent while the new active node has already committed epoch+1.
 * Anything else is a blocker and never permission to write.
 */
export function evaluateRelationshipPair(localState, peerState) {
  const blockers = []
  let local
  let peer
  try {
    local = assertValidRelationship(localState)
  } catch (error) {
    blockers.push(blocker('relationship_local_invalid', error.message, 'local'))
  }
  try {
    peer = assertValidRelationship(peerState)
  } catch (error) {
    blockers.push(blocker('relationship_peer_invalid', error.message, 'peer'))
  }
  if (blockers.length > 0) {
    return { ok: false, adopt: false, blockers, local: relationshipSummary(localState), peer: relationshipSummary(peerState) }
  }
  if (local.nodeId === peer.nodeId) {
    blockers.push(blocker('relationship_same_node', '本机与对端记录了相同的节点身份。'))
  }
  if (local.relationshipId !== peer.relationshipId) {
    blockers.push(blocker('relationship_id_mismatch', '两端不属于同一次配对关系。'))
  }
  if (blockers.length > 0) {
    return { ok: false, adopt: false, blockers, local: relationshipSummary(local), peer: relationshipSummary(peer) }
  }
  if (local.epoch === peer.epoch) {
    if (local.activeNodeId !== peer.activeNodeId) {
      blockers.push(blocker('relationship_split_brain', '两端在相同代次记录了不同的活动节点，必须在核对后修复关系状态。'))
    }
    if (local.handover && peer.handover && local.handover.id !== peer.handover.id) {
      blockers.push(blocker('relationship_handover_conflict', '两端记录了不同的提升意图。'))
    }
    return { ok: blockers.length === 0, adopt: false, blockers, local: relationshipSummary(local), peer: relationshipSummary(peer) }
  }
  if (peer.epoch === local.epoch + 1
    && local.handover
    && local.handover.toEpoch === peer.epoch
    && local.handover.toNodeId === peer.activeNodeId
    && peer.handover === null) {
    return {
      ok: true,
      adopt: true,
      blockers: [],
      local: relationshipSummary(local),
      peer: relationshipSummary(peer),
    }
  }
  if (local.epoch === peer.epoch + 1
    && peer.handover
    && peer.handover.toEpoch === local.epoch
    && peer.handover.toNodeId === local.activeNodeId
    && local.handover === null) {
    return {
      ok: false,
      adopt: false,
      peerMustAdopt: true,
      blockers: [
        blocker('relationship_peer_promotion_pending', '对端已提升本机为活动节点但尚未完成本地状态更新；对端完成前不会恢复写入或同步。', 'peer'),
      ],
      local: relationshipSummary(local),
      peer: relationshipSummary(peer),
    }
  }
  blockers.push(blocker(
    'relationship_epoch_mismatch',
    `两端关系代次不一致（本机 ${local.epoch}，对端 ${peer.epoch}），且不符合一次未完成的计划内提升。`,
  ))
  return { ok: false, adopt: false, blockers, local: relationshipSummary(local), peer: relationshipSummary(peer) }
}

/**
 * Adopt the peer's committed promotion result on the old active node. Only the
 * exact planned handover shape is accepted; any other divergence is rejected.
 */
export function adoptPeerPromotion(localState, peerState, now = new Date()) {
  const local = assertValidRelationship(localState)
  const check = evaluateRelationshipPair(local, peerState)
  if (!check.ok || check.adopt !== true) {
    throw new RelationshipError(
      'relationship_adopt_not_allowed',
      '对端关系状态不是一次可确认完成的计划内提升，拒绝直接采用。',
    )
  }
  return assertValidRelationship({
    ...local,
    activeNodeId: check.peer.activeNodeId,
    epoch: check.peer.epoch,
    handover: null,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  }, local.nodeId)
}

export function createPromotionIntent(state, now = new Date()) {
  const local = assertValidRelationship(state)
  if (local.activeNodeId !== local.nodeId) {
    throw new RelationshipError('relationship_not_active', '只有当前活动节点可以发起计划内提升。')
  }
  if (local.handover) {
    throw new RelationshipError('relationship_handover_in_progress', '已有进行中的提升意图。')
  }
  const startedAt = (now instanceof Date ? now : new Date(now)).toISOString()
  return assertValidRelationship({
    ...local,
    handover: {
      id: randomUUID(),
      phase: 'promoting',
      fromNodeId: local.nodeId,
      toNodeId: peerNodeId(local.nodeId),
      fromEpoch: local.epoch,
      toEpoch: local.epoch + 1,
      startedAt,
    },
    updatedAt: startedAt,
  }, local.nodeId)
}

export function cancelPromotionIntent(state, now = new Date()) {
  const local = assertValidRelationship(state)
  if (!local.handover) {
    throw new RelationshipError('relationship_no_handover', '没有可取消的提升意图。')
  }
  return assertValidRelationship({
    ...local,
    handover: null,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  }, local.nodeId)
}

/**
 * Receiver-side promotion check. The receiver may only accept the promotion
 * that the current active peer announced for this exact epoch, while the
 * receiver's DSH is stopped and its standby data is refreshed to the latest
 * snapshot. It returns the receiver's new relationship state.
 */
export function acceptPromotion({
  receiverState,
  senderState,
  promotion,
  dshProcessCount,
  standbyFresh = false,
  now = new Date(),
}) {
  const receiver = assertValidRelationship(receiverState)
  const sender = assertValidRelationship(senderState)
  const blockers = []
  if (receiver.activeNodeId === receiver.nodeId) {
    blockers.push(blocker('promotion_receiver_not_standby', '本机已经是活动节点，无需提升。'))
  }
  if (receiver.epoch !== sender.epoch) {
    blockers.push(blocker('promotion_epoch_mismatch', '两端关系代次不一致，不能提升。'))
  }
  if (sender.nodeId === receiver.nodeId) {
    blockers.push(blocker('promotion_sender_is_self', '提升请求的发起节点无效。'))
  }
  if (sender.activeNodeId !== sender.nodeId) {
    blockers.push(blocker('promotion_sender_not_active', '发起提升的节点当前不是活动节点。'))
  }
  if (receiver.relationshipId !== sender.relationshipId) {
    blockers.push(blocker('promotion_relationship_mismatch', '提升请求不属于当前配对关系。'))
  }
  const intent = sender.handover
  if (!intent) {
    blockers.push(blocker('promotion_intent_missing', '发起节点没有计划内提升意图。'))
  } else {
    if (promotion && promotion.id !== intent.id) {
      blockers.push(blocker('promotion_intent_mismatch', '提升请求与发起节点的提升意图不一致。'))
    }
    if (intent.toNodeId !== receiver.nodeId || intent.fromNodeId !== sender.nodeId) {
      blockers.push(blocker('promotion_target_mismatch', '提升意图的目标不是本机。'))
    }
    if (intent.fromEpoch !== receiver.epoch || intent.toEpoch !== receiver.epoch + 1) {
      blockers.push(blocker('promotion_epoch_mismatch', '提升意图的代次与本机不一致。'))
    }
  }
  if (!Number.isInteger(dshProcessCount) || dshProcessCount !== 0) {
    blockers.push(blocker(
      'promotion_standby_dsh_running',
      Number.isInteger(dshProcessCount) && dshProcessCount > 0
        ? `待命端仍有 ${dshProcessCount} 个 DSH 进程，必须先停止 DSH 才能提升。`
        : '无法确认待命端 DSH 进程数为 0，拒绝提升。',
    ))
  }
  if (standbyFresh !== true) {
    blockers.push(blocker('promotion_standby_not_refreshed', '待命端活动数据尚未刷新到最新快照，不能提升。'))
  }
  if (blockers.length > 0) {
    throw new RelationshipError(blockers[0].code, blockers[0].message, { blockers })
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  return assertValidRelationship({
    ...receiver,
    activeNodeId: receiver.nodeId,
    epoch: receiver.epoch + 1,
    handover: null,
    updatedAt: at,
  }, receiver.nodeId)
}

export function completePromotionOnSender(senderState, receiverState, now = new Date()) {
  const sender = assertValidRelationship(senderState)
  const receiver = assertValidRelationship(receiverState)
  if (!sender.handover) {
    throw new RelationshipError('promotion_intent_missing', '本机没有提升意图，不能完成提升。')
  }
  if (receiver.nodeId !== sender.handover.toNodeId || receiver.activeNodeId !== receiver.nodeId) {
    throw new RelationshipError('promotion_result_invalid', '对端尚未确认成为活动节点。')
  }
  if (receiver.epoch !== sender.handover.toEpoch) {
    throw new RelationshipError('promotion_result_invalid', '对端提升后的代次与计划不一致。')
  }
  if (receiver.relationshipId !== sender.relationshipId) {
    throw new RelationshipError('promotion_result_invalid', '对端关系标识不一致。')
  }
  return assertValidRelationship({
    ...sender,
    activeNodeId: receiver.nodeId,
    epoch: receiver.epoch,
    handover: null,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  }, sender.nodeId)
}

/**
 * Follow an already-committed planned promotion on the old active node. This
 * is the crash-recovery path: the peer has epoch+1 and names itself active,
 * and the local node still holds the matching handover intent.
 */
export function planRelationshipReconciliation(localState, peerState) {
  const check = evaluateRelationshipPair(localState, peerState)
  if (check.adopt) {
    return {
      state: adoptPeerPromotion(localState, peerState),
      adopted: true,
      peerMustAdopt: false,
      blockers: [],
      check,
    }
  }
  return {
    state: localState,
    adopted: false,
    peerMustAdopt: check.peerMustAdopt === true,
    blockers: check.blockers,
    check,
  }
}

/**
 * Receiver-side gate for an active sender writing to this standby node. The
 * caller must reconcile a pending planned promotion first; any remaining
 * blocker denies the write.
 */
export function evaluateStandbySender({ localState, senderState }) {
  const blockers = []
  let local = null
  let sender = null
  try {
    local = assertValidRelationship(localState)
  } catch (error) {
    blockers.push(blocker('relationship_local_invalid', error.message, 'local'))
  }
  try {
    sender = assertValidRelationship(senderState)
  } catch (error) {
    blockers.push(blocker('relationship_sender_invalid', error.message, 'peer'))
  }
  if (blockers.length > 0) return { ok: false, blockers, local, sender }
  if (sender.nodeId === local.nodeId) {
    blockers.push(blocker('relationship_same_node', '写入方不能是本机节点。'))
  }
  if (sender.nodeId !== peerNodeId(local.nodeId)) {
    blockers.push(blocker('relationship_peer_mismatch', '写入方不是本机配对的对端节点。', 'peer'))
  }
  const pair = evaluateRelationshipPair(local, sender)
  if (pair.adopt) {
    blockers.push(blocker(
      'relationship_adoption_required',
      '发送方已经完成对本次计划内提升的提交，本机需要先采用该提升结果。',
    ))
  } else if (!pair.ok) {
    blockers.push(...pair.blockers)
  }
  if (local.activeNodeId === local.nodeId) {
    blockers.push(blocker('relationship_local_not_standby', '本机当前是活动节点，不能作为待命端接收写入。'))
  }
  if (sender.activeNodeId !== sender.nodeId) {
    blockers.push(blocker('relationship_sender_not_active', '发送方当前不是活动节点，拒绝写入待命端。'))
  }
  if (sender.handover) {
    blockers.push(blocker('relationship_sender_handover', '发送方正在提升对端，提升完成前不接受普通写入。'))
  }
  return { ok: blockers.length === 0, blockers, local, sender }
}

export class RelationshipStore {
  constructor({ stateDir, nodeId }) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('stateDir is required')
    if (!NODE_IDS.includes(nodeId)) throw new Error(`unknown node identity: ${String(nodeId)}`)
    this.stateDir = path.resolve(stateDir)
    this.nodeId = nodeId
    this.stateFile = path.join(this.stateDir, RELATIONSHIP_FILE)
    this._ensuring = null
    this._writes = Promise.resolve()
  }

  async ensure() {
    if (!this._ensuring) {
      this._ensuring = (async () => {
        try {
          return await this.read()
        } catch (error) {
          if (error instanceof RelationshipError && error.code === 'relationship_missing') {
            throw new RelationshipError(
              'relationship_not_initialized',
              '关系状态尚未初始化：请先完成配对，由配对流程建立唯一的活动节点与代次。',
            )
          }
          throw error
        }
      })().finally(() => {
        this._ensuring = null
      })
    }
    return this._ensuring
  }

  async read() {
    let text
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new RelationshipError('relationship_missing', '关系状态尚未初始化。', { cause: error })
      }
      throw new RelationshipError('relationship_read_failed', `关系状态读取失败：${error.message}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new RelationshipError('relationship_invalid', '关系状态不是有效 JSON。', { cause: error })
    }
    return assertValidRelationship(parsed, this.nodeId)
  }

  async write(value) {
    const normalized = assertValidRelationship(value, this.nodeId)
    const run = async () => {
      await mkdir(this.stateDir, { recursive: true })
      const temporary = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
      try {
        await replaceFileWithRetry(temporary, this.stateFile)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw new RelationshipError('relationship_write_failed', `关系状态写入失败：${error.message}`, { cause: error })
      }
      return normalized
    }
    // Serialize writes inside this process; temporary files avoid torn
    // cross-process reads, and the rename retry absorbs transient Windows locks.
    const pending = this._writes.then(run, run)
    this._writes = pending.then(() => undefined, () => undefined)
    return pending
  }

  async summary() {
    return relationshipSummary(await this.ensure())
  }
}

/**
 * One-time read of the previous role-state file so an existing paired
 * installation can be migrated without re-pairing. Only a clean active/standby
 * pair at the same generation is convertible; anything else is refused so an
 * in-flight old activation is never silently reinterpreted.
 */
export async function migrateLegacyRoleState(stateDir, localNode) {
  const file = path.join(path.resolve(stateDir), 'role-state.json')
  let parsed
  try {
    parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new RelationshipError('relationship_migration_failed', `读取旧角色状态失败：${error.message}`, { cause: error })
  }
  const cleanLocal = (parsed.state === 'active' && localNode === 'source')
    || (parsed.state === 'standby' && localNode === 'target')
  if (!cleanLocal || parsed.owner !== 'source' || !Number.isInteger(parsed.generation) || parsed.generation < 1) {
    throw new RelationshipError(
      'relationship_migration_unsupported',
      '旧角色状态不是干净的“源端 active / 目标端 standby”关系，无法自动迁移；请先核对现场并由操作者重新配对或恢复。',
    )
  }
  let setup = null
  try {
    setup = JSON.parse((await readFile(path.join(path.resolve(stateDir), 'setup.json'), 'utf8')).replace(/^\uFEFF/, ''))
  } catch {}
  const peerDeviceId = setup?.peer?.deviceId
  if (!setup?.deviceId || !peerDeviceId) {
    throw new RelationshipError(
      'relationship_migration_unsupported',
      '旧角色状态缺少可推导的配对关系标识（setup.json 中的双端设备标识），无法自动迁移。',
    )
  }
  const relationshipId = createHash('sha256')
    .update([setup.deviceId, peerDeviceId].sort().join('|'))
    .digest('hex')
    .slice(0, 32)
  return createInitialRelationship({
    localNode,
    activeNode: 'source',
    epoch: parsed.generation,
    relationshipId,
  })
}
