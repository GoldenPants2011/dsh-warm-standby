import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createReceiverUiServer } from '../src/receiver-ui-server.js'
import { mirrorSourceRole } from '../src/flow-stage.js'
import { createInitialRoleState, RoleStateStore } from '../src/role-state.js'
import { STAGING_STATE_SCHEMA } from '../src/staging-engine.js'

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return `http://127.0.0.1:${address.port}`
}

function requestWithHost(url, host) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { host },
    }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
      })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', reject)
    request.end()
  })
}

test('target UI status is loopback-only, read-only and exposes only a safe staging summary', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-target-ui-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  const server = createReceiverUiServer({ stateDir, stagingDir, linkPort: 43170 })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))

  const emptyStatus = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(emptyStatus.app.name, 'DSH 独立暖备')
  assert.equal(emptyStatus.receiver.role, 'standby-target')
  assert.equal(emptyStatus.receiver.activation, 'not_implemented')
  assert.equal(emptyStatus.receiver.linkPort, 43170)
  assert.equal(emptyStatus.receiver.loopbackOnly, true)
  assert.equal(emptyStatus.staging.exists, false)
  assert.equal(emptyStatus.staging.sessions.count, 0)
  assert.equal(emptyStatus.roleState.localRole, 'target')
  assert.equal(emptyStatus.roleState.owner, 'source')
  assert.equal(emptyStatus.roleState.generation, 1)
  assert.equal(emptyStatus.roleState.state, 'standby')
  assert.deepEqual(emptyStatus.applyRuns, { workspaceFiles: false, activation: false })
  assert.equal(emptyStatus.flow.index, 2)

  const page = await fetch(`${baseUrl}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const pageHtml = await page.text()
  assert.match(pageHtml, /DSH 独立暖备 · 目标端/)
  assert.match(pageHtml, /\/target-app\.js/)
  const targetScript = await (await fetch(`${baseUrl}/target-app.js`)).text()
  assert.match(targetScript, /目标端接收状态/)
  assert.match(targetScript, /function renderFlowChain/)
  assert.match(targetScript, /function toggleCardCollapsed/)
  assert.match(targetScript, /function renderFlowOverview/)
  assert.match(targetScript, /仅写入目标数据（不翻转所有权）/)
  assert.match(targetScript, /function scrollToStage/)
  assert.match(targetScript, /phase-jump/)
  assert.match(targetScript, /back-to-top/)
  assert.match(targetScript, /flow-lane-/)
  assert.match(targetScript, /双端时序/)
  assert.match(targetScript, /stage: '01'/)
  assert.match(targetScript, /stage: '06'/)
  assert.match(targetScript, /写入目标工作区文件/)
  assert.match(targetScript, /归档写入记录并返回准备阶段/)
  assert.match(targetScript, /rewindWorkspaceRecordFromUi/)
  assert.match(targetScript, /api\/target\/workspace-files\/rewind/)
  assert.match(targetScript, /仅写了工作区文件：可安全返回准备阶段/)
  assert.match(targetScript, /function canRewindWorkspaceOnly/)
  assert.match(targetScript, /写入目标 DSH 数据（会话\/附件\/workspace\.json）/)
  assert.match(targetScript, /已排除（不参与写入）/)
  assert.match(targetScript, /已排除不参与写入的工作区/)
  assert.match(targetScript, /renderProgressPanel/)
  assert.match(targetScript, /api\/target\/progress/)
  assert.match(targetScript, /button-guide/)
  assert.match(targetScript, /按钮说明/)
  assert.match(targetScript, /result-highlight/)
  assert.match(targetScript, /renderStartupGuardCard/)
  assert.match(targetScript, /目标 DSH 启动安全闸门/)
  assert.match(targetScript, /目标 DSH 正在运行，但切换安全条件未全部满足/)
  assert.match(targetScript, /function renderDshRuntimeBanner/)
  assert.match(targetScript, /renderAutoSyncCard/)
  assert.match(targetScript, /api\/target\/auto-sync/)
  assert.match(targetScript, /自动同步两端开关（目标端）/)
  assert.match(targetScript, /不会结束 DSH 进程/)
  assert.match(targetScript, /等待目标端开启自动同步/)
  assert.match(targetScript, /阶段按两端角色与目标端持久记录计算，表示当前流程所处步骤，不因单次同步回退/)
  assert.match(targetScript, /renderBackupCleanupCard/)
  assert.match(targetScript, /备份占用与清理（目标端）/)
  assert.match(targetScript, /api\/target\/backups/)
  assert.match(targetScript, /清理选中备份/)
  assert.match(targetScript, /当前引用（受保护）/)
  assert.match(targetScript, /阶段锁已启用/)
  assert.match(targetScript, /function targetStageActionLock/)
  assert.match(targetScript, /targetStageActionLock\('sessionPreview'\)/)
  assert.match(targetScript, /targetStageActionLock\('profileInstall'\)/)
  const progress = await (await fetch(`${baseUrl}/api/target/progress`)).json()
  assert.equal(progress.ok, true)
  assert.ok(Array.isArray(progress.operations))
  const targetStages = [...targetScript.matchAll(/number: '0\d'/g)].map(match => match[0])
  assert.deepEqual(targetStages.slice(0, 7), [1, 2, 3, 4, 5, 6, 7].map(n => `number: '0${n}'`))
  assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200)
  assert.equal((await fetch(`${baseUrl}/app.js`)).status, 404)

  const refusedMethod = await fetch(`${baseUrl}/api/target/status`, { method: 'POST' })
  assert.equal(refusedMethod.status, 405)
  assert.equal(refusedMethod.headers.get('allow'), 'GET')
  assert.equal((await refusedMethod.json()).error, 'method_not_allowed')
  assert.equal((await fetch(`${baseUrl}/api/unknown`)).status, 404)

  const foreignHost = await requestWithHost(`${baseUrl}/api/target/status`, 'attacker.example')
  assert.equal(foreignHost.status, 403)

  const sourceHome = 'C:\\secret-source-home\\.dsh'
  await mkdir(stateDir, { recursive: true })
  await writeFile(path.join(stateDir, 'staging-state.json'), JSON.stringify({
    schema: STAGING_STATE_SCHEMA,
    role: 'standby-target',
    updatedAt: '2026-01-02T03:04:05.000Z',
    source: { dshHome: sourceHome, profile: 'desktop', dshVersion: '0.4.1-alpha.1' },
    app: { id: 'dsh-warm-standby', name: 'DSH 独立暖备', version: '0.1.0' },
    lastBatchId: 'batch-1234567890abcdef',
    manifest: {
      sessions: { count: 4, totalFrames: 12, totalBytes: 12345 },
      attachments: {
        counts: {
          imageObjects: 2,
          fileObjects: 1,
          objectBytes: 9999,
          verifiedObjects: 3,
          aliases: 1,
          validAliases: 1,
        },
      },
      workspace: {
        sha256: 'a'.repeat(64),
        count: 2,
        sizeBytes: 777,
        workspaces: [
          { id: 'w1', title: 'Workspace one', path: 'X:\\missing-a' },
          { id: 'w2', title: 'Workspace two', path: 'X:\\missing-b' },
        ],
      },
      profile: { dshVersion: '0.4.1-alpha.1', bundleCount: 5, sessionPresets: [] },
    },
  }, null, 2))

  const populated = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(populated.staging.exists, true)
  assert.equal(populated.staging.updatedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(populated.staging.lastBatchId, 'batch-1234567890abcdef')
  assert.deepEqual(populated.staging.source, {
    profile: 'desktop',
    dshVersion: '0.4.1-alpha.1',
  })
  assert.equal(populated.staging.sessions.count, 4)
  assert.equal(populated.staging.sessions.totalFrames, 12)
  assert.equal(populated.staging.attachments.counts.verifiedObjects, 3)
  assert.equal(populated.staging.workspace.sha256, 'a'.repeat(64))
  assert.equal(populated.staging.workspace.sizeBytes, 777)
  assert.equal(populated.pathMapping.summary.total, 2)
  assert.equal(populated.pathMapping.summary.unresolvedCount, 2)
  assert.equal(populated.pathMapping.workspaces[0].prefillTargetPath, 'X:\\missing-a')
  assert.equal(JSON.stringify(populated).includes('secret-source-home'), false)
  assert.equal(JSON.stringify(populated).includes('dshHome'), false)
})

test('target UI path mapping API validates and persists the editable config file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-target-mapping-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  const existingA = path.join(root, 'existing-a')
  const existingB = path.join(root, 'existing-b')
  await mkdir(existingA, { recursive: true })
  await mkdir(existingB, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const registryText = JSON.stringify({
    unit: 'workspace',
    tables: {
      workspaces: {
        w1: { title: 'Workspace one', defaultEnvironmentId: 'e1', sessionIds: [] },
        w2: { title: 'Workspace two', defaultEnvironmentId: 'e2', sessionIds: [] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: 'X:\\missing-a' }] },
        e2: { resources: [{ kind: 'dir', path: 'X:\\missing-b' }] },
      },
    },
  }, null, 2)
  await mkdir(path.join(stagingDir, 'storages'), { recursive: true })
  await writeFile(path.join(stagingDir, 'storages', 'workspace.json'), registryText, 'utf8')
  const registrySha256 = createHash('sha256').update(registryText).digest('hex')
  await writeFile(path.join(stateDir, 'staging-state.json'), JSON.stringify({
    schema: STAGING_STATE_SCHEMA,
    role: 'standby-target',
    updatedAt: '2026-01-02T03:04:05.000Z',
    source: { dshHome: 'C:\\source\\.dsh', profile: 'desktop', dshVersion: '0.4.1-alpha.1' },
    app: { id: 'dsh-warm-standby', name: 'DSH 独立暖备', version: '0.1.0' },
    lastBatchId: 'batch-1',
    manifest: {
      ready: true,
      sessions: { count: 1, totalFrames: 2, totalBytes: 100 },
      attachments: { counts: { verifiedObjects: 0, objectBytes: 0 } },
      workspace: {
        sha256: registrySha256,
        count: 2,
        sizeBytes: Buffer.byteLength(registryText),
        workspaces: [
          { id: 'w1', title: 'Workspace one', path: 'X:\\missing-a' },
          { id: 'w2', title: 'Workspace two', path: 'X:\\missing-b' },
        ],
      },
      profile: { dshVersion: '0.4.1-alpha.1', bundleCount: 1, sessionPresets: [] },
    },
  }, null, 2))

  const server = createReceiverUiServer({ stateDir, stagingDir, linkPort: 43170 })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))

  const initial = await (await fetch(`${baseUrl}/api/target/path-mapping`)).json()
  assert.equal(initial.pathMapping.configExists, false)
  assert.equal(initial.pathMapping.workspaces.length, 2)
  assert.equal(initial.pathMapping.summary.unresolvedCount, 2)
  assert.equal(initial.pathMapping.workspaces[0].prefillTargetPath, 'X:\\missing-a')

  const mappingPage = await fetch(`${baseUrl}/mapping`)
  assert.equal(mappingPage.status, 200)
  assert.match(await mappingPage.text(), /\/target-mapping\.js/)
  const mappingScript = await (await fetch(`${baseUrl}/target-mapping.js`)).text()
  assert.match(mappingScript, /保存映射/)
  assert.match(mappingScript, /本机目标路径/)
  assert.match(mappingScript, /prefillTargetPath/)
  assert.match(mappingScript, /纳入热备映射/)
  assert.match(mappingScript, /excludedWorkspaceIds/)
  assert.match(mappingScript, /流程阶段锁定/)
  assert.match(mappingScript, /flowGates/)

  const saveResponse = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { w1: existingA, w2: existingB } }),
  })
  const saved = await saveResponse.json()
  assert.equal(saveResponse.status, 200, JSON.stringify(saved))
  assert.equal(saved.saved, true)
  assert.equal(saved.pathMapping.configExists, true)
  assert.equal(saved.pathMapping.summary.mappedCount, 2)
  assert.equal(saved.pathMapping.workspaces.every(item => item.mode === 'mapped'), true)
  assert.equal(saved.workspacePreview.ok, true)
  assert.equal(saved.workspacePreview.summary.totalWorkspaces, 2)
  assert.equal(saved.workspacePreview.summary.mappedWorkspaces, 2)
  const configFile = JSON.parse(await readFile(path.join(stateDir, 'path-mapping.json'), 'utf8'))
  assert.equal(configFile.schema, 'dsh-warm-standby/path-mapping@1')
  assert.equal(configFile.entries.length, 2)
  assert.equal(configFile.entries.find(entry => entry.workspaceId === 'w1').targetPath, existingA)

  const excludedResponse = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mappings: { w1: existingA, w2: existingB },
      excludedWorkspaceIds: ['w2'],
    }),
  })
  const excluded = await excludedResponse.json()
  assert.equal(excludedResponse.status, 200, JSON.stringify(excluded))
  assert.equal(excluded.pathMapping.summary.mappedCount, 1)
  assert.equal(excluded.pathMapping.summary.excludedCount, 1)
  assert.equal(excluded.pathMapping.summary.unresolvedCount, 0)
  assert.equal(excluded.pathMapping.workspaces.find(item => item.workspaceId === 'w2').mode, 'excluded')
  assert.equal(excluded.workspacePreview.ok, true)
  assert.equal(excluded.workspacePreview.summary.mappedWorkspaces, 1)
  assert.equal(excluded.workspacePreview.summary.excludedWorkspaces, 1)
  assert.equal(excluded.workspacePreview.summary.unresolvedWorkspaces, 0)
  const excludedConfig = JSON.parse(await readFile(path.join(stateDir, 'path-mapping.json'), 'utf8'))
  assert.equal(excludedConfig.entries.find(entry => entry.workspaceId === 'w2').excluded, true)
  assert.equal(excludedConfig.entries.find(entry => entry.workspaceId === 'w1').excluded, false)

  const unknownExcluded = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { w1: existingA, w2: existingB }, excludedWorkspaceIds: ['nope'] }),
  })
  assert.equal(unknownExcluded.status, 400)
  assert.equal((await unknownExcluded.json()).error, 'path_mapping_unknown_workspace')

  const badExcluded = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { w1: existingA, w2: existingB }, excludedWorkspaceIds: 'w2' }),
  })
  assert.equal(badExcluded.status, 400)
  assert.equal((await badExcluded.json()).error, 'path_mapping_invalid')

  const relative = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { w1: 'relative\\path' } }),
  })
  assert.equal(relative.status, 400)
  assert.equal((await relative.json()).error, 'path_mapping_relative_target')

  const unknown = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mappings: { 'not-a-workspace': existingA } }),
  })
  assert.equal(unknown.status, 400)
  assert.equal((await unknown.json()).error, 'path_mapping_unknown_workspace')

  const wrongType = await fetch(`${baseUrl}/api/target/path-mapping`, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ mappings: {} }),
  })
  assert.equal(wrongType.status, 415)

  const wrongMethod = await fetch(`${baseUrl}/api/target/path-mapping`, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET, PUT')
  assert.equal((await fetch(`${baseUrl}/api/target/path-mapping`, { method: 'DELETE' })).status, 405)
})

test('target UI locks earlier-stage mutations after a target write record exists', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-target-ui-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  await mkdir(stateDir, { recursive: true })
  await mkdir(stagingDir, { recursive: true })
  const server = createReceiverUiServer({ stateDir, stagingDir, linkPort: 43170 })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))

  await writeFile(path.join(stateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  const earlyActions = [
    ['/api/target/session-alignment/preview', 'POST', {}],
    ['/api/target/profile/install', 'POST', {}],
    ['/api/target/activation/backup', 'POST', {}],
    ['/api/target/path-mapping', 'PUT', { mappings: {} }],
  ]
  for (const [pathname, method, body] of earlyActions) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 409, `${method} ${pathname}`)
    assert.equal((await response.json()).error, 'stage_locked', `${method} ${pathname}`)
  }

  await writeFile(path.join(stateDir, 'activation-apply-run.json'), '{}', 'utf8')
  for (const pathname of ['/api/target/workspace-files/apply', '/api/target/activation/apply']) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })
    assert.equal(response.status, 409, pathname)
    assert.equal((await response.json()).error, 'stage_locked_after_dsh_apply', pathname)
  }
})

test('target UI archives a workspace-only apply record back to preparation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-target-ui-rewind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  await mkdir(stateDir, { recursive: true })
  await mkdir(stagingDir, { recursive: true })
  await new RoleStateStore({ stateDir, localRole: 'target' }).ensure()
  await mirrorSourceRole(stateDir, createInitialRoleState('source'))
  await writeFile(
    path.join(stateDir, 'workspace-files-apply-run.json'),
    JSON.stringify({ schema: 'dsh-warm-standby/workspace-files-apply-run@1', appliedAt: '2027-01-01T05:37:33.775Z' }),
    'utf8',
  )
  const server = createReceiverUiServer({
    stateDir,
    stagingDir,
    linkPort: 43170,
    systemProbe: async () => ({ dshProcessCount: 0 }),
  })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))

  const before = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(before.flow.gates.stage06Started, true)
  assert.equal(before.flow.gates.writeStarted, true)
  assert.equal(before.flow.gates.actions.sessionPreview.locked, true)
  assert.equal(before.flow.gates.actions.workspaceFilesApply.locked, true)
  assert.equal(before.flow.gates.actions.workspaceFilesApply.code, 'source_not_fenced')
  const noConfirm = await fetch(`${baseUrl}/api/target/workspace-files/rewind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(noConfirm.status, 400)
  assert.equal((await noConfirm.json()).error, 'workspace_files_rewind_confirmation_required')
  const response = await fetch(`${baseUrl}/api/target/workspace-files/rewind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  const result = await response.json()
  assert.equal(result.ok, true)
  assert.equal(result.result.archivedFile, 'workspace-files-apply-run.json')
  await assert.rejects(readFile(path.join(stateDir, 'workspace-files-apply-run.json')), { code: 'ENOENT' })
  const archiveDir = path.join(stateDir, 'activation-resets', result.result.archiveName)
  const archived = JSON.parse(await readFile(path.join(archiveDir, 'workspace-files-apply-run.json'), 'utf8'))
  assert.equal(archived.appliedAt, '2027-01-01T05:37:33.775Z')
  const metadata = JSON.parse(await readFile(path.join(archiveDir, 'reset.json'), 'utf8'))
  assert.equal(metadata.schema, 'dsh-warm-standby/workspace-files-rewind@1')
  const after = await (await fetch(`${baseUrl}/api/target/status`)).json()
  assert.equal(after.flow.gates.stage06Started, false)
  assert.equal(after.flow.gates.actions.sessionPreview.locked, false)
  const progress = await (await fetch(`${baseUrl}/api/target/progress`)).json()
  const operation = progress.operations.find(item => item.key === 'target-workspace-files-rewind')
  assert.equal(operation.state, 'completed')
  assert.equal(operation.result.archiveName, result.result.archiveName)

  const recordFile = path.join(stateDir, 'workspace-files-apply-run.json')
  await writeFile(recordFile, '{}', 'utf8')
  await mirrorSourceRole(stateDir, {
    ...createInitialRoleState('source'),
    state: 'fenced',
    activationId: 'activation-rewind-1',
  })
  const fenced = await fetch(`${baseUrl}/api/target/workspace-files/rewind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(fenced.status, 409)
  assert.equal((await fenced.json()).error, 'workspace_files_rewind_source_not_active')

  await mirrorSourceRole(stateDir, { ...createInitialRoleState('source'), generation: 2 })
  const generationMismatch = await fetch(`${baseUrl}/api/target/workspace-files/rewind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(generationMismatch.status, 409)
  assert.equal((await generationMismatch.json()).error, 'workspace_files_rewind_generation_mismatch')
})

test('target UI direct writes require a same-generation source write fence and workspace apply record', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-target-ui-fence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const stagingDir = path.join(root, 'staging')
  await mkdir(stateDir, { recursive: true })
  await mkdir(stagingDir, { recursive: true })
  await new RoleStateStore({ stateDir, localRole: 'target' }).ensure()
  await mirrorSourceRole(stateDir, createInitialRoleState('source'))
  const server = createReceiverUiServer({
    stateDir,
    stagingDir,
    linkPort: 43170,
    systemProbe: async () => ({ dshProcessCount: 0 }),
  })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const post = pathname => fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })

  for (const pathname of ['/api/target/workspace-files/apply', '/api/target/activation/apply']) {
    const response = await post(pathname)
    assert.equal(response.status, 409, pathname)
    assert.equal((await response.json()).error, 'source_not_fenced', pathname)
  }

  await mirrorSourceRole(stateDir, {
    ...createInitialRoleState('source'),
    state: 'fenced',
    activationId: 'activation-1',
  })
  const fencedWorkspace = await post('/api/target/workspace-files/apply')
  assert.equal(fencedWorkspace.status, 409)
  assert.equal((await fencedWorkspace.json()).error, 'activation_backup_missing')
  const fencedDsh = await post('/api/target/activation/apply')
  assert.equal(fencedDsh.status, 409)
  assert.equal((await fencedDsh.json()).error, 'workspace_files_apply_required')

  await writeFile(path.join(stateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  const fencedDshWithWorkspace = await post('/api/target/activation/apply')
  assert.equal(fencedDshWithWorkspace.status, 409)
  assert.equal((await fencedDshWithWorkspace.json()).error, 'target_dsh_home_unconfigured')
})
