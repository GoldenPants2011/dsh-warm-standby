import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createReceiverUiServer } from '../src/receiver-ui-server.js'
import { RoleStateStore } from '../src/role-state.js'
import { buildSessionAlignmentPlan, encodeWorkspaceGroup } from '../src/session-alignment.js'
import {
  createSessionAlignmentPreviewController,
  SESSION_PREVIEW_SCHEMA,
} from '../src/session-alignment-preview.js'
import { STAGING_STATE_SCHEMA } from '../src/staging-engine.js'
import { createOperationTracker } from '../src/operation-progress.js'
import { saveStandbyPathsConfig } from '../src/standby-paths.js'
import { decodeZstdFrame, scanZstdFrames } from '../src/zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(lines) {
  return zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

function decodeFrames(buffer) {
  const scan = scanZstdFrames(buffer)
  assert.equal(scan.tornStart, undefined)
  return scan.frames.map(item =>
    decodeZstdFrame(buffer.subarray(item.start, item.end))
      .toString('utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line)))
}

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-session-preview-'))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  const sourceW1 = path.join(root, 'source', 'w1')
  const sourceW2 = path.join(root, 'source', 'w2')
  const targetW1 = path.join(root, 'target', 'w1')
  await mkdir(sourceW1, { recursive: true })
  await mkdir(sourceW2, { recursive: true })
  await mkdir(targetW1, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(stagingDir, { recursive: true })

  const dir1 = '11111111-1111-4111-8111-111111111111'
  const id1 = `session-${dir1}`
  const rel1 = `sessions/${encodeWorkspaceGroup(sourceW1)}/${dir1}/session.v4.jsonl.zstd`
  const buffer1 = Buffer.concat([
    frame([JSON.stringify({ type: 'session', version: 4, id: id1, cwd: path.join(sourceW1, 'sub') })]),
    frame([
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        data: {
          cwd: path.join(sourceW1, 'sub'),
          path: path.join(sourceW1, 'sub', 'file.txt'),
          text: path.join(sourceW1, 'sub', 'keep'),
        },
      }),
    ]),
  ])
  const dir2 = '22222222-2222-4222-8222-222222222222'
  const id2 = `session-${dir2}`
  const rel2 = `sessions/${encodeWorkspaceGroup(sourceW2)}/${dir2}/session.v4.jsonl.zstd`
  const buffer2 = Buffer.concat([
    frame([JSON.stringify({ type: 'session', version: 4, id: id2, cwd: sourceW2 })]),
    frame([JSON.stringify({ type: 'user/message', seq: 1, data: { path: path.join(sourceW2, 'file.txt') } })]),
  ])
  const dir3 = '33333333-3333-4333-8333-333333333333'
  const id3 = `session-${dir3}`
  const rel3 = `sessions/${encodeWorkspaceGroup(path.join(root, 'orphan'))}/${dir3}/session.v4.jsonl.zstd`
  const buffer3 = frame([JSON.stringify({ type: 'session', version: 4, id: id3, cwd: path.join(root, 'orphan') })])

  const files = new Map([[rel1, buffer1], [rel2, buffer2], [rel3, buffer3]])
  for (const [relativePath, buffer] of files) {
    const destination = path.join(stagingDir, ...relativePath.split('/'))
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, buffer)
  }

  const state = {
    schema: STAGING_STATE_SCHEMA,
    role: 'standby-target',
    updatedAt: '2026-12-31T15:00:00.000Z',
    source: { dshHome: path.join(root, 'source-dsh'), profile: 'desktop', dshVersion: '0.4.1-alpha.1' },
    app: { id: 'dsh-warm-standby', name: 'DSH 独立暖备', version: '0.1.0' },
    lastBatchId: 'batch-preview-fixture',
    manifest: {
      ready: true,
      sessions: {
        count: 3,
        totalFrames: 5,
        totalBytes: buffer1.length + buffer2.length + buffer3.length,
        items: [
          {
            id: id1,
            group: encodeWorkspaceGroup(sourceW1),
            relativePath: rel1,
            header: { id: id1, cwd: path.join(sourceW1, 'sub') },
            workspaceTitles: ['共享工作区'],
            completeFrames: 2,
            completeBytes: buffer1.length,
          },
          {
            id: id2,
            group: encodeWorkspaceGroup(sourceW2),
            relativePath: rel2,
            header: { id: id2, cwd: sourceW2 },
            workspaceTitles: ['共享工作区'],
            completeFrames: 2,
            completeBytes: buffer2.length,
          },
          {
            id: id3,
            group: encodeWorkspaceGroup(path.join(root, 'orphan')),
            relativePath: rel3,
            header: { id: id3, cwd: path.join(root, 'orphan') },
            workspaceTitles: [],
            completeFrames: 1,
            completeBytes: buffer3.length,
          },
        ],
      },
      attachments: { counts: { verifiedObjects: 0, objectBytes: 0 } },
      workspace: {
        sha256: 'a'.repeat(64),
        count: 2,
        sizeBytes: 100,
        workspaces: [
          { id: 'w1', title: '共享工作区', path: sourceW1 },
          { id: 'w2', title: '共享工作区', path: sourceW2 },
        ],
      },
      profile: { dshVersion: '0.4.1-alpha.1', bundleCount: 1, sessionPresets: [] },
    },
  }

  const mappingView = {
    workspaces: [
      {
        workspaceId: 'w1',
        title: '共享工作区',
        sourcePath: sourceW1,
        targetPath: targetW1,
        mode: 'mapped',
      },
      {
        workspaceId: 'w2',
        title: '共享工作区',
        sourcePath: sourceW2,
        targetPath: sourceW2,
        mode: 'identity',
      },
    ],
  }

  const receiver = {
    async readState() {
      return state
    },
    stagingPath(relativePath) {
      return path.join(stagingDir, ...relativePath.split('/'))
    },
  }

  return {
    root,
    stateDir,
    stagingDir,
    sourceW1,
    sourceW2,
    targetW1,
    state,
    mappingView,
    receiver,
    dir1,
    dir2,
    rel1,
    rel2,
    rel3,
    buffer1,
    buffer2,
    buffer3,
  }
}

test('duplicate workspace titles remain distinct workspaces in the alignment plan', async t => {
  const fixture = await createFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const plan = buildSessionAlignmentPlan({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.summary.totalSessions, 3)
  assert.equal(plan.summary.alignedSessions, 2)
  assert.equal(plan.summary.cwdRewrites, 1)
  assert.equal(plan.summary.groupMoves, 1)
  assert.equal(plan.summary.orphanSessions, 1)
  const byId = new Map(plan.items.map(item => [item.id, item]))
  assert.equal(byId.get('session-' + fixture.dir1).targetCwd, path.join(fixture.targetW1, 'sub'))
  assert.equal(byId.get('session-' + fixture.dir2).targetCwd, fixture.sourceW2)
  assert.notEqual(byId.get('session-' + fixture.dir1).workspaceId, byId.get('session-' + fixture.dir2).workspaceId)
})

test('preview controller rewrites cwd and moves groups only inside the preview area', async t => {
  const fixture = await createFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const controller = createSessionAlignmentPreviewController({
    receiver: fixture.receiver,
    stateDir: fixture.stateDir,
    loadMappingView: async () => fixture.mappingView,
  })

  const before = await controller.getStatus({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(before.plan.ok, true)
  assert.equal(before.job, null)
  assert.equal(before.lastReport, null)

  const first = await controller.start({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(first.started, true)
  const second = await controller.start({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(second.started, false)
  assert.equal(second.busy, true)
  await controller.waitForIdle()

  const after = await controller.getStatus({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(after.job.state, 'completed')
  assert.equal(after.job.totalSessions, 2)
  assert.equal(after.job.completedSessions, 2)
  assert.equal(after.job.changedSessions, 1)
  assert.equal(after.job.groupMovedSessions, 1)
  assert.equal(after.job.rewrittenFields, 3)
  assert.equal(after.job.processedFrames, 4)
  assert.equal(after.job.skippedSessions, 1)
  assert.equal(after.job.skippedOrphans, 1)
  assert.equal(after.lastReport.schema, SESSION_PREVIEW_SCHEMA)
  assert.equal(after.lastReport.dryRun, true)
  assert.equal(after.lastReport.itemCount, 2)
  assert.equal(after.lastReport.stats.completedSessions, 2)

  const targetGroup = encodeWorkspaceGroup(fixture.targetW1)
  const preview1 = path.join(controller.outputDir, targetGroup, fixture.dir1, 'session.v4.jsonl.zstd')
  const framesOut = decodeFrames(await readFile(preview1))
  assert.equal(framesOut[0][0].cwd, path.join(fixture.targetW1, 'sub'))
  assert.equal(framesOut[1][0].data.cwd, path.join(fixture.targetW1, 'sub'))
  assert.equal(framesOut[1][0].data.path, path.join(fixture.targetW1, 'sub', 'file.txt'))
  assert.equal(framesOut[1][0].data.text, path.join(fixture.sourceW1, 'sub', 'keep'))

  const preview2 = path.join(
    controller.outputDir,
    encodeWorkspaceGroup(fixture.sourceW2),
    fixture.dir2,
    'session.v4.jsonl.zstd',
  )
  assert.deepEqual(await readFile(preview2), fixture.buffer2)

  assert.deepEqual(await readFile(fixture.receiver.stagingPath(fixture.rel1)), fixture.buffer1)
  assert.deepEqual(await readFile(fixture.receiver.stagingPath(fixture.rel2)), fixture.buffer2)
  await assert.rejects(
    readFile(path.join(controller.outputDir, encodeWorkspaceGroup(path.join(fixture.root, 'orphan')), '33333333-3333-4333-8333-333333333333', 'session.v4.jsonl.zstd')),
    { code: 'ENOENT' },
  )

  const report = JSON.parse(await readFile(controller.reportFile, 'utf8'))
  assert.equal(report.schema, SESSION_PREVIEW_SCHEMA)
  assert.equal(report.dryRun, true)
  assert.equal(report.wroteStaging, false)
  assert.equal(report.wroteDshData, false)
  assert.equal(report.items.length, 2)
  assert.equal(report.skipped.orphans, 1)
})

test('preview controller refuses to start while session mapping is incomplete', async t => {
  const fixture = await createFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  const mappingView = {
    workspaces: fixture.mappingView.workspaces.map(item => ({
      ...item,
      targetPath: '',
      mode: 'unmapped',
    })),
  }
  const controller = createSessionAlignmentPreviewController({
    receiver: fixture.receiver,
    stateDir: fixture.stateDir,
    loadMappingView: async () => mappingView,
  })
  const result = await controller.start({
    stagingState: fixture.state,
    mappingView,
  })
  assert.equal(result.started, false)
  assert.equal(result.blocked, true)
  assert.ok(result.blockers.some(item => item.code === 'target_session_mapping_incomplete'))
  assert.ok(result.warnings.some(item => item.code === 'target_session_orphan_excluded'))
  const status = await controller.getStatus({ stagingState: fixture.state, mappingView })
  assert.equal(status.job, null)
  assert.equal(status.plan.ok, false)
  assert.equal(status.lastReport, null)
  await assert.rejects(stat(controller.outputDir), { code: 'ENOENT' })
  assert.deepEqual(await readFile(fixture.receiver.stagingPath(fixture.rel1)), fixture.buffer1)
})

test('preview controller cleans partial output when a session cannot be processed', async t => {
  const fixture = await createFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await rm(fixture.receiver.stagingPath(fixture.rel2), { force: true })
  const controller = createSessionAlignmentPreviewController({
    receiver: fixture.receiver,
    stateDir: fixture.stateDir,
    loadMappingView: async () => fixture.mappingView,
  })
  const result = await controller.start({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(result.started, true)
  await controller.waitForIdle()
  const status = await controller.getStatus({
    stagingState: fixture.state,
    mappingView: fixture.mappingView,
  })
  assert.equal(status.job.state, 'failed')
  assert.ok(status.job.error?.message)
  assert.equal(status.job.finishedAt !== null, true)
  assert.equal(status.lastReport, null)
  await assert.rejects(stat(controller.outputDir), { code: 'ENOENT' })
  await assert.rejects(stat(controller.reportFile), { code: 'ENOENT' })
  assert.deepEqual(await readFile(fixture.receiver.stagingPath(fixture.rel1)), fixture.buffer1)
})

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return `http://127.0.0.1:${address.port}`
}

test('target UI exposes session alignment and gated preview job API', async t => {
  const fixture = await createFixture()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await rm(fixture.sourceW1, { recursive: true, force: true })
  await new RoleStateStore({ stateDir: fixture.stateDir, localRole: 'target' }).ensure()
  await writeFile(
    path.join(fixture.stateDir, 'staging-state.json'),
    JSON.stringify(fixture.state, null, 2),
    'utf8',
  )
  await saveStandbyPathsConfig({
    stateDir: fixture.stateDir,
    side: 'target',
    updates: { stagingDir: fixture.stagingDir },
  })
  const progress = createOperationTracker()
  const server = createReceiverUiServer({
    stateDir: fixture.stateDir,
    linkPort: 43170,
    progress,
  })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))

  const initial = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(initial.sessionAlignment.ok, false)
  assert.equal(initial.sessionAlignment.summary.totalSessions, 3)
  assert.equal(initial.sessionAlignment.summary.mappingIncomplete, 1)
  assert.equal(initial.sessionPreview.job, null)
  assert.equal(initial.sessionPreview.lastReport, null)

  const noJson = await fetch(`${baseUrl}/api/target/session-alignment/preview`, { method: 'POST' })
  assert.equal(noJson.status, 415)

  const wrongType = await fetch(`${baseUrl}/api/target/session-alignment/preview`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(wrongType.status, 415)

  const blocked = await fetch(`${baseUrl}/api/target/session-alignment/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(blocked.status, 409)
  const blockedBody = await blocked.json()
  assert.equal(blockedBody.error, 'session_preview_blocked')
  assert.ok(blockedBody.blockers.some(item => item.code === 'target_session_mapping_incomplete'))

  const save = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mappings: {
        w1: fixture.targetW1,
        w2: fixture.sourceW2,
      },
    }),
  })
  assert.equal(save.status, 200)

  const ready = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(ready.sessionAlignment.ok, true)
  assert.equal(ready.sessionAlignment.summary.alignedSessions, 2)

  const started = await fetch(`${baseUrl}/api/target/session-alignment/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(started.status, 202)
  const startedBody = await started.json()
  assert.equal(startedBody.ok, true)
  assert.equal(startedBody.job.state, 'running')

  let status = null
  for (let attempt = 0; attempt < 100; attempt += 1) {
    status = await (await fetch(`${baseUrl}/api/target/status`)).json()
    if (status.sessionPreview.job?.state === 'completed' || status.sessionPreview.job?.state === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(status.sessionPreview.job.state, 'completed')
  assert.equal(status.sessionPreview.job.completedSessions, 2)
  assert.equal(status.sessionPreview.job.changedSessions, 1)
  assert.equal(status.sessionPreview.job.groupMovedSessions, 1)
  assert.equal(status.sessionPreview.lastReport.stats.completedSessions, 2)
  assert.equal(status.sessionPreview.lastReport.stats.skippedOrphans, 1)

  const progressPayload = await (await fetch(`${baseUrl}/api/target/progress`)).json()
  const previewOperation = progressPayload.operations.find(item => item.key === 'session-preview')
  assert.equal(previewOperation.state, 'completed')
  assert.equal(previewOperation.completed, 2)
  assert.equal(previewOperation.total, 2)
  const mappingPayload = await (await fetch(`${baseUrl}/api/target/path-mapping`)).json()
  assert.equal(mappingPayload.flowGates.stage06Started, false)

  await writeFile(path.join(fixture.stateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  const lockedStatus = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(lockedStatus.flow.gates.stage06Started, true)
  assert.equal(lockedStatus.flow.gates.actions.sessionPreview.locked, true)
  assert.equal(lockedStatus.flow.gates.actions.profileInstall.locked, true)
  assert.equal(lockedStatus.flow.gates.actions.activationBackup.locked, true)
  assert.equal(lockedStatus.flow.gates.actions.mappingEdit.locked, true)
  assert.equal(lockedStatus.flow.gates.actions.workspaceFilesApply.locked, true)
  assert.equal(lockedStatus.flow.gates.actions.workspaceFilesApply.code, 'source_not_fenced')
  const lockedPreview = await fetch(`${baseUrl}/api/target/session-alignment/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(lockedPreview.status, 409)
  assert.equal((await lockedPreview.json()).error, 'stage_locked')
  const lockedMapping = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { w1: fixture.targetW1, w2: fixture.sourceW2 } }),
  })
  assert.equal(lockedMapping.status, 409)
  assert.equal((await lockedMapping.json()).error, 'stage_locked')

  await writeFile(path.join(fixture.stateDir, 'activation-apply-run.json'), '{}', 'utf8')
  const afterDshStatus = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(afterDshStatus.flow.gates.actions.workspaceFilesApply.locked, true)
  assert.equal(afterDshStatus.flow.gates.actions.workspaceFilesApply.code, 'stage_locked_after_dsh_apply')
  assert.equal(afterDshStatus.flow.gates.actions.dshDataApply.locked, true)

  const duplicateWarnings = status.pathMapping.workspaces.filter(item => item.title === '共享工作区')
  assert.equal(duplicateWarnings.length, 2)
  assert.equal(new Set(duplicateWarnings.map(item => item.workspaceId)).size, 2)
  assert.equal(new Set(duplicateWarnings.map(item => item.sourcePath)).size, 2)
})
