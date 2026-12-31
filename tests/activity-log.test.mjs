import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createActivityLogger, sanitizeLogDetails } from '../src/activity-log.js'

test('activity log redacts secret-looking fields and bounds values', () => {
  const sanitized = sanitizeLogDetails({
    apiKey: 'never',
    nested: { token: 'never', safe: 'ok', linkKey: 'never' },
    list: [{ secret: 'never', count: 2 }],
    big: 'x'.repeat(2000),
  })
  assert.deepEqual(sanitized, {
    nested: { safe: 'ok' },
    list: [{ count: 2 }],
    big: 'x'.repeat(500),
  })
})

test('activity logger writes user actions and panel state changes, reads recent and rotates files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-activity-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const logger = createActivityLogger({ stateDir: root, app: 'test', maxBytes: 500, maxRotated: 2 })
  for (let index = 0; index < 20; index += 1) {
    await logger.action('user_action_demo', `action ${index}`, { count: index, secretToken: 'never-log' })
    await logger.state('panel_state_demo', `state ${index}`, { ready: index % 2 === 0 })
  }
  const { entries } = await logger.readRecent(500)
  assert.ok(entries.length > 0)
  assert.ok(entries.some(entry => entry.category === 'user_action' && entry.event === 'user_action_demo'))
  assert.ok(entries.some(entry => entry.category === 'panel_state'))
  for (const entry of entries) {
    assert.equal(entry.app, 'test')
    assert.equal(typeof entry.time, 'string')
    assert.equal(JSON.stringify(entry).includes('never-log'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(entry.details ?? {}, 'secretToken'), false)
  }
  const files = await readdir(path.join(root, 'logs'))
  assert.ok(files.includes('activity.jsonl'))
  assert.ok(files.includes('activity.jsonl.1'))
  assert.ok(files.includes('activity.jsonl.2'))
})
