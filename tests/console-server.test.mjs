import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createNodeConsole } from '../src/console-server.js'
import { createInitialRelationship, RelationshipStore } from '../src/relationship.js'

async function makeConsole(t, { nodeId = 'source', peerUrl = 'http://127.0.0.1:1' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-console-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  const store = new RelationshipStore({ stateDir, nodeId })
  await store.write(createInitialRelationship({ localNode: nodeId, activeNodeId: 'source', relationshipId: 'pair-1' }))
  const server = createNodeConsole({
    stateDir,
    nodeId,
    relationshipStore: store,
    peerUrl,
    linkKeyFile: path.join(root, 'link-key.txt'),
    detectionOptions: {
      homeDir: root,
      dshHome: path.join(root, 'dsh'),
      env: { DSH_VERSION: '0.4.1-alpha.1' },
      discoverExecutable: false,
    },
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  return { root, stateDir, server, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

test('console serves the single-node shell, reports the relationship and drops legacy activation routes', async t => {
  const { baseUrl } = await makeConsole(t)
  const shell = await fetch(`${baseUrl}/`)
  assert.equal(shell.status, 200)
  const html = await shell.text()
  assert.match(html, /console\.js/)
  assert.match(html, /控制台/)
  const script = await fetch(`${baseUrl}/console.js`)
  assert.equal(script.status, 200)
  const consoleScript = await script.text()
  assert.match(consoleScript, /节点与匹配状态/)
  assert.match(consoleScript, /function fmtBytes/)
  assert.match(consoleScript, /展开\/收起待命端路径映射/)
  assert.match(consoleScript, /展开\/收起活动日志/)
  assert.match(consoleScript, /kv-highlight/)
  assert.match(consoleScript, /is-completed/)
  assert.match(consoleScript, /立即同步/)
  assert.match(consoleScript, /提升待命节点为 active/)
  assert.match(consoleScript, /\/api\/sync\/all/)
  assert.match(consoleScript, /待命端活动数据/)
  assert.match(consoleScript, /快照已同步/)
  assert.match(consoleScript, /当前没有同步或提升操作/)
  assert.match(consoleScript, /serverIsBusy/)
  assert.match(consoleScript, /\/api\/handover\/orchestrate/)
  assert.match(consoleScript, /hasTextSelection/)
  assert.match(consoleScript, /pointerDownInside/)
  assert.match(consoleScript, /当前 active 路径/)
  assert.doesNotMatch(consoleScript, /创建待命端备份/)
  assert.doesNotMatch(consoleScript, /生成会话改写预览/)
  assert.equal((await fetch(`${baseUrl}/app.js`)).status, 404)

  const health = await (await fetch(`${baseUrl}/api/health`)).json()
  assert.equal(health.status, 'ok')
  assert.equal(health.nodeId, 'source')

  const status = await (await fetch(`${baseUrl}/api/status`)).json()
  assert.equal(status.ok, true)
  assert.equal(status.local.nodeId, 'source')
  assert.equal(status.local.activeNodeId, 'source')
  assert.equal(status.local.epoch, 1)
  assert.equal(status.localIsActive, true)
  assert.equal(status.canControl, true)
  assert.equal(status.handover, null)

  for (const [route, method] of [
    ['/api/baseline', 'POST'],
    ['/api/activation/prepare', 'POST'],
    ['/api/activation/fence', 'POST'],
    ['/api/activation/claim', 'POST'],
    ['/api/delta', 'GET'],
  ]) {
    const response = await fetch(`${baseUrl}${route}`, { method })
    assert.equal(response.status, 404, `${method} ${route}`)
  }
  const storage = await fetch(`${baseUrl}/api/storage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(storage.status, 405)
})

test('auto-sync API defaults to enabled and persists validated settings for the active node', async t => {
  const { baseUrl, stateDir } = await makeConsole(t)
  const initial = await (await fetch(`${baseUrl}/api/auto-sync`)).json()
  assert.equal(initial.enabled, true)
  assert.equal(initial.state, 'waiting')

  const saved = await fetch(`${baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, pollMs: 1000, quietMs: 2000 }),
  })
  assert.equal(saved.status, 200)
  const savedBody = await saved.json()
  assert.equal(savedBody.enabled, true)
  assert.equal(savedBody.pollMs, 1000)
  assert.equal(savedBody.quietMs, 2000)
  const file = JSON.parse(await readFile(path.join(stateDir, 'auto-sync.json'), 'utf8'))
  assert.equal(file.enabled, true)
  assert.equal(file.pollMs, 1000)

  const invalid = await fetch(`${baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pollMs: 1 }),
  })
  assert.equal(invalid.status, 400)
  const empty = await fetch(`${baseUrl}/api/auto-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(empty.status, 400)
})

test('console rejects unsupported methods and unknown API routes', async t => {
  const { baseUrl } = await makeConsole(t)
  for (const route of ['/api/health', '/api/status', '/api/progress']) {
    const response = await fetch(`${baseUrl}${route}`, { method: 'POST' })
    assert.equal(response.status, 405, route)
  }
  const unknown = await fetch(`${baseUrl}/api/nope`)
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).error, 'not_found')
})

test('a standby console reports read-only and exposes no control actions', async t => {
  const { baseUrl } = await makeConsole(t, { nodeId: 'target' })
  const status = await (await fetch(`${baseUrl}/api/status`)).json()
  assert.equal(status.local.nodeId, 'target')
  assert.equal(status.local.activeNodeId, 'source')
  assert.equal(status.localIsActive, false)
  assert.equal(status.canControl, false)
  const sync = await fetch(`${baseUrl}/api/staging/sync`, { method: 'POST' })
  assert.equal(sync.status, 409)
  assert.equal((await sync.json()).error, 'node_not_active')
})
