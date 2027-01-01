import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createInitialRoleState } from '../src/role-state.js'
import { createStandbyServer } from '../src/server.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(value) {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function startServer(t, detectionOptions, stateDir) {
  const server = createStandbyServer({ detectionOptions, stateDir })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  const address = server.address()
  assert.equal(typeof address, 'object')
  return { baseUrl: `http://127.0.0.1:${address.port}` }
}

async function startFixtureServer(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-server-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return startServer(t, {
    homeDir: root,
    dshHome: path.join(root, 'missing-dsh'),
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  }, path.join(root, 'app-state'))
}

async function createReadyFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-server-ready-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  await writeFileAt(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bundle'] } },
    dependencies: { 'demo-bundle': '1.0.0' },
  }, null, 2))
  await writeFileAt(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: 'workspace',
    global: { defaultWorkspaceId: 'w1', workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        w1: { title: 'Demo workspace', defaultEnvironmentId: 'e1', sessionIds: ['alpha'] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: 'X:\\demo' }] },
      },
    },
  }, null, 2))
  const sessionFile = path.join(dshHome, 'sessions', 'demo', 'alpha', 'session.v4.jsonl.zstd')
  await writeFileAt(sessionFile, Buffer.concat([
    frame({ type: 'session', version: 4, id: 'alpha' }),
    frame({ seq: 1 }),
  ]))
  const detectionOptions = {
    homeDir: root,
    dshHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  }
  const stateDir = path.join(root, 'app-state')
  const { baseUrl } = await startServer(t, detectionOptions, stateDir)
  return { root, dshHome, sessionFile, stateDir, baseUrl }
}

test('serves the standalone shell and a read-only environment API', async t => {
  const { baseUrl } = await startFixtureServer(t)

  const page = await fetch(`${baseUrl}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /^text\/html/)
  assert.match(await page.text(), /DSH 独立暖备/)
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)

  const script = await fetch(`${baseUrl}/app.js`)
  assert.equal(script.status, 200)
  assert.match(script.headers.get('content-type'), /^text\/javascript/)
  const scriptText = await script.text()
  assert.match(scriptText, /function renderHeader/)
  assert.match(scriptText, /function renderFlowChain/)
  assert.match(scriptText, /function toggleCardCollapsed/)
  assert.match(scriptText, /function renderExecutorCard/)
  assert.match(scriptText, /function renderFlowOverview/)
  assert.match(scriptText, /function scrollToStage/)
  assert.match(scriptText, /function renderBackToTop/)
  assert.match(scriptText, /function roleStateSignature/)
  assert.match(scriptText, /state\.staging\?\.roleState \?\? state\.preflight\?\.roleState/)
  assert.match(scriptText, /function renderRoleIndicator/)
  assert.match(scriptText, /启动核对：双端不一致/)
  assert.match(scriptText, /单步写栅栏/)
  assert.match(scriptText, /进入写栅栏只修改本机源端角色为 fenced\/owner=source/)
  assert.match(scriptText, /仅写入目标数据（不翻转所有权）/)
  assert.match(scriptText, /推送暂存到目标端（源端发起）/)
  assert.match(scriptText, /业务工作区文件：源端盘点与推送暂存/)
  assert.match(scriptText, /激活前准备与只读预检（源端）/)
  assert.match(scriptText, /激活执行器（源端编排，目标端写入）与所有权翻转/)
  assert.match(scriptText, /releaseFailedFence/)
  assert.match(scriptText, /解除源端写栅栏（未写入目标文件）/)
  assert.match(scriptText, /renderProgressPanel/)
  assert.match(scriptText, /api\/progress/)
  assert.match(scriptText, /button-guide/)
  assert.match(scriptText, /按钮说明/)
  assert.match(scriptText, /result-highlight/)
  assert.match(scriptText, /renderAutoSyncCard/)
  assert.match(scriptText, /api\/auto-sync/)
  assert.match(scriptText, /自动同步（空闲时增量推送）/)
  assert.match(scriptText, /两端开关都开启/)
  assert.match(scriptText, /function cancelFence/)
  assert.match(scriptText, /api\/activation\/cancel-fence/)
  assert.match(scriptText, /取消写栅栏（恢复活动源端）/)
  assert.match(scriptText, /已在写栅栏/)
  assert.match(scriptText, /阶段锁已启用/)
  assert.match(scriptText, /归档写入记录并返回准备阶段/)
  assert.match(scriptText, /function stageActionLock/)
  assert.match(scriptText, /stageActionLock\('autoSync'\)/)
  assert.match(scriptText, /仅写入（未翻转所有权）/)
  assert.match(scriptText, /phase-jump/)
  assert.match(scriptText, /back-to-top/)
  assert.match(scriptText, /执行激活器（写入 \+ 翻转）/)
  assert.match(scriptText, /const FLOW_LANES/)
  assert.match(scriptText, /flow-lane-/)
  assert.match(scriptText, /flow-chain-current/)
  assert.match(scriptText, /owners: \['target'\]/)
  assert.match(scriptText, /stage: '01'/)
  assert.match(scriptText, /stage: '06'/)
  const sourceStages = [...scriptText.matchAll(/number: '0\d'/g)].map(match => match[0])
  assert.deepEqual(sourceStages.slice(0, 7), [1, 2, 3, 4, 5, 6, 7].map(n => `number: '0${n}'`))

  const styles = await fetch(`${baseUrl}/styles.css`)
  assert.equal(styles.status, 200)
  assert.match(styles.headers.get('content-type'), /^text\/css/)
  const stylesText = await styles.text()
  assert.match(stylesText, /\.plugin-grid/)
  assert.match(stylesText, /\.flow-chain\b/)
  assert.match(stylesText, /\.card-toggle\b/)
  assert.match(stylesText, /\.card-stage\b/)
  assert.match(stylesText, /\.flow-lane\b/)
  assert.match(stylesText, /\.flow-owner\b/)
  assert.match(stylesText, /\.flow-overview\b/)
  assert.match(stylesText, /\.back-to-top\b/)
  assert.match(stylesText, /\.is-jump-target\b/)

  const executeGet = await fetch(`${baseUrl}/api/activation/execute`)
  assert.equal(executeGet.status, 405)
  assert.equal(executeGet.headers.get('allow'), 'POST')
  const fenceGet = await fetch(`${baseUrl}/api/activation/fence`)
  assert.equal(fenceGet.status, 405)
  assert.equal(fenceGet.headers.get('allow'), 'POST')
  const runGet = await fetch(`${baseUrl}/api/activation/run`)
  assert.equal(runGet.status, 200)
  assert.equal((await runGet.json()).run, null)
  const refusedRun = await fetch(`${baseUrl}/api/activation/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(refusedRun.status, 400)
  assert.equal((await refusedRun.json()).error, 'activation_run_confirmation_required')

  const health = await fetch(`${baseUrl}/api/health`)
  assert.equal(health.status, 200)
  const healthBody = await health.json()
  assert.equal(healthBody.status, 'ok')
  assert.equal(healthBody.readOnly, true)
  assert.equal(healthBody.app.id, 'dsh-warm-standby')

  const environment = await fetch(`${baseUrl}/api/environment`)
  assert.equal(environment.status, 200)
  assert.equal(environment.headers.get('cache-control'), 'no-store')
  const body = await environment.json()
  assert.equal(body.mode, 'read-only')
  assert.equal(body.dsh.homeExists, false)
  assert.equal(body.dsh.version, '0.4.1-alpha.1')
  assert.equal(body.plugins.bundleCount, 0)
  assert.equal(body.sessions.count, 0)
  assert.ok(Array.isArray(body.warnings))
  assert.ok(body.warnings.length > 0)

  const manifest = await fetch(`${baseUrl}/api/manifest`)
  assert.equal(manifest.status, 200)
  assert.equal(manifest.headers.get('cache-control'), 'no-store')
  const manifestBody = await manifest.json()
  assert.equal(manifestBody.mode, 'read-only')
  assert.match(manifestBody.schema, /^dsh-warm-standby\/inventory-manifest@/)
  assert.equal(manifestBody.ready, false)
  assert.equal(manifestBody.sessions.count, 0)
  assert.equal(manifestBody.attachments.counts.imageObjects, 0)
  assert.equal(manifestBody.whitelist.included.length, 3)
  assert.ok(manifestBody.issues.some(issue => issue.scope === 'environment'))

  const baseline = await fetch(`${baseUrl}/api/baseline`)
  assert.equal(baseline.status, 200)
  assert.deepEqual(await baseline.json(), { baseline: { exists: false } })

  const missingDelta = await fetch(`${baseUrl}/api/delta`)
  assert.equal(missingDelta.status, 409)
  assert.equal((await missingDelta.json()).error, 'baseline_missing')

  const refusedBaseline = await fetch(`${baseUrl}/api/baseline`, { method: 'POST' })
  assert.equal(refusedBaseline.status, 409)
  assert.equal((await refusedBaseline.json()).error, 'baseline_requires_ready_manifest')

  const staging = await fetch(`${baseUrl}/api/staging/status`)
  const stagingBody = await staging.json()
  assert.equal(stagingBody.configured, false)

  const unconfiguredSync = await fetch(`${baseUrl}/api/staging/sync`, { method: 'POST' })
  assert.equal(unconfiguredSync.status, 409)
  assert.equal((await unconfiguredSync.json()).error, 'staging_not_configured')
})

test('records a local baseline, detects an appended frame and clears it', async t => {
  const fixture = await createReadyFixture(t)

  const initialBaseline = await fetch(`${fixture.baseUrl}/api/baseline`)
  assert.equal(initialBaseline.status, 200)
  assert.equal((await initialBaseline.json()).baseline.exists, false)

  const missingDelta = await fetch(`${fixture.baseUrl}/api/delta`)
  assert.equal(missingDelta.status, 409)
  assert.equal((await missingDelta.json()).error, 'baseline_missing')

  const saved = await fetch(`${fixture.baseUrl}/api/baseline`, { method: 'POST' })
  assert.equal(saved.status, 201)
  const savedBody = await saved.json()
  assert.equal(savedBody.baseline.exists, true)
  assert.equal(savedBody.manifest.ready, true)
  assert.equal(savedBody.manifest.sessions.count, 1)
  assert.equal(savedBody.baseline.sessions.totalFrames, 2)
  const recordedAt = savedBody.baseline.recordedAt

  const currentBaseline = await fetch(`${fixture.baseUrl}/api/baseline`)
  const currentBaselineBody = await currentBaseline.json()
  assert.equal(currentBaselineBody.baseline.exists, true)
  assert.equal(currentBaselineBody.baseline.recordedAt, recordedAt)

  const unchanged = await fetch(`${fixture.baseUrl}/api/delta`)
  assert.equal(unchanged.status, 200)
  const unchangedBody = await unchanged.json()
  assert.equal(unchangedBody.diff.compatible, true)
  assert.equal(unchangedBody.diff.ready, true)
  assert.equal(unchangedBody.diff.summary.changed, false)
  assert.equal(unchangedBody.diff.summary.needsTransfer, false)
  assert.equal(unchangedBody.diff.sessions.unchanged, 1)
  assert.equal(unchangedBody.current.sessions.items[0].completeFrames, 2)

  await appendFile(fixture.sessionFile, frame({ seq: 2 }))
  const changed = await fetch(`${fixture.baseUrl}/api/delta`)
  assert.equal(changed.status, 200)
  const changedBody = await changed.json()
  assert.equal(changedBody.diff.compatible, true)
  assert.equal(changedBody.diff.summary.changed, true)
  assert.equal(changedBody.diff.summary.needsTransfer, true)
  assert.equal(changedBody.diff.sessions.appended.length, 1)
  assert.equal(changedBody.diff.sessions.appended[0].addedFrames, 1)
  assert.equal(changedBody.diff.sessions.appended[0].prefixVerified, true)
  assert.equal(changedBody.current.sessions.items[0].completeFrames, 3)

  const cleared = await fetch(`${fixture.baseUrl}/api/baseline`, { method: 'DELETE' })
  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { baseline: { exists: false } })
  const deltaAfterClear = await fetch(`${fixture.baseUrl}/api/delta`)
  assert.equal(deltaAfterClear.status, 409)
  assert.equal((await deltaAfterClear.json()).error, 'baseline_missing')
})

test('rejects unsupported methods and unknown routes', async t => {
  const { baseUrl } = await startFixtureServer(t)

  const post = await fetch(`${baseUrl}/api/environment`, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET')
  assert.match(await post.text(), /不支持此请求方法/)

  const putBaseline = await fetch(`${baseUrl}/api/baseline`, { method: 'PUT' })
  assert.equal(putBaseline.status, 405)
  assert.equal(putBaseline.headers.get('allow'), 'GET, POST, DELETE')

  const missingApi = await fetch(`${baseUrl}/api/not-found`)
  assert.equal(missingApi.status, 404)
  assert.deepEqual(await missingApi.json(), { error: 'not_found' })

  const missingPage = await fetch(`${baseUrl}/not-found`)
  assert.equal(missingPage.status, 404)
  assert.match(await missingPage.text(), /未找到页面/)
})

test('auto-sync API defaults to disabled and persists validated settings', async t => {
  const fixture = await createReadyFixture(t)
  await mkdir(fixture.stateDir, { recursive: true })
  await writeFile(
    path.join(fixture.stateDir, 'role-state.json'),
    JSON.stringify(createInitialRoleState('source'), null, 2),
  )

  const initialResponse = await fetch(`${fixture.baseUrl}/api/auto-sync`)
  assert.equal(initialResponse.status, 200)
  const initial = await initialResponse.json()
  assert.equal(initial.enabled, false)
  assert.equal(initial.pollMs, 3000)
  assert.equal(initial.quietMs, 10000)
  assert.equal(initial.configured, false)
  assert.equal(initial.targetAutoSyncEnabled, null)

  const savedResponse = await fetch(`${fixture.baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, pollMs: 2000, quietMs: 5000 }),
  })
  assert.equal(savedResponse.status, 200)
  const saved = await savedResponse.json()
  assert.equal(saved.enabled, true)
  assert.equal(saved.pollMs, 2000)
  assert.equal(saved.quietMs, 5000)
  const persisted = JSON.parse(await readFile(path.join(fixture.stateDir, 'auto-sync.json'), 'utf8'))
  assert.equal(persisted.schema, 'dsh-warm-standby/auto-sync@1')
  assert.equal(persisted.enabled, true)
  assert.equal(persisted.pollMs, 2000)
  assert.equal(persisted.quietMs, 5000)

  const noJson = await fetch(`${fixture.baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(noJson.status, 415)
  const empty = await fetch(`${fixture.baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(empty.status, 400)
  assert.equal((await empty.json()).error, 'auto_sync_config_empty')
  const invalid = await fetch(`${fixture.baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pollMs: 100 }),
  })
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error, 'auto_sync_config_invalid')
  const disabled = await fetch(`${fixture.baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal(disabled.status, 200)
  assert.equal((await disabled.json()).enabled, false)

  const runGet = await fetch(`${fixture.baseUrl}/api/auto-sync/run`)
  assert.equal(runGet.status, 405)
  assert.equal(runGet.headers.get('allow'), 'POST')
  const unconfiguredRun = await fetch(`${fixture.baseUrl}/api/auto-sync/run`, { method: 'POST' })
  assert.equal(unconfiguredRun.status, 409)
  assert.equal((await unconfiguredRun.json()).error, 'staging_not_configured')
})

test('fence cancel API is POST-only, requires explicit confirmation and a configured peer', async t => {
  const fixture = await createReadyFixture(t)
  const get = await fetch(`${fixture.baseUrl}/api/activation/cancel-fence`)
  assert.equal(get.status, 405)
  assert.equal(get.headers.get('allow'), 'POST')
  const missing = await fetch(`${fixture.baseUrl}/api/activation/cancel-fence`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).error, 'activation_fence_cancel_confirmation_required')
  const unconfigured = await fetch(`${fixture.baseUrl}/api/activation/cancel-fence`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(unconfigured.status, 409)
  assert.equal((await unconfigured.json()).error, 'activation_not_configured')
})
