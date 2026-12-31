import assert from 'node:assert/strict'
import test from 'node:test'
import { createOperationTracker } from '../src/operation-progress.js'

test('operation tracker records progress, completion and sanitized results', () => {
  const tracker = createOperationTracker()
  const operation = tracker.start('manifest', {
    label: '生成源端清单',
    message: '准备扫描',
    unit: 'steps',
    total: 4,
  })
  operation.update({ completed: 2, message: '校验会话帧 2/4' })
  assert.deepEqual(
    tracker.list().map(item => [item.key, item.state, item.completed, item.total]),
    [['manifest', 'running', 2, 4]],
  )
  operation.complete({ message: '源端清单已就绪', result: { sessions: 3, nested: { ok: true } } })
  const completed = tracker.list()[0]
  assert.equal(completed.state, 'completed')
  assert.equal(completed.completed, 4)
  assert.equal(completed.message, '源端清单已就绪')
  assert.deepEqual(completed.result, { sessions: 3, nested: { ok: true } })
  assert.equal(typeof completed.finishedAt, 'string')
})

test('operation tracker can fail running work by key and trims old entries', () => {
  const tracker = createOperationTracker({ maxOperations: 2 })
  tracker.start('environment', { label: '检测环境', message: '读取', unit: 'steps', total: 4 })
  tracker.start('stage-receive', { label: '接收暂存', unit: 'bytes', total: 100 })
  tracker.failKey('stage-receive', { code: 'link_failed', message: '接收中断' })
  const failed = tracker.get('stage-receive')
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error.code, 'link_failed')
  assert.equal(failed.message, '接收中断')
  tracker.start('profile-receive', { label: '接收 Profile', unit: 'bytes', total: 10 })
  assert.equal(tracker.list().length, 2)
  assert.equal(tracker.list().some(item => item.key === 'environment'), false)
})
