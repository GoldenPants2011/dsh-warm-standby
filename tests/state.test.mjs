import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { resolveStateDir } from '../src/state.js'

test('resolves app state under local app data and never inside DSH data', () => {
  const win = resolveStateDir({
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    platform: 'win32',
    homeDir: 'C:\\Users\\demo',
  })
  assert.equal(win, path.join('C:\\Users\\demo\\AppData\\Local', 'dsh-warm-standby'))

  const mac = resolveStateDir({ env: {}, platform: 'darwin', homeDir: '/Users/demo' })
  assert.equal(mac, path.join('/Users/demo', 'Library', 'Application Support', 'dsh-warm-standby'))

  const linux = resolveStateDir({ env: { XDG_STATE_HOME: '/home/demo/state' }, platform: 'linux', homeDir: '/home/demo' })
  assert.equal(linux, path.join('/home/demo/state', 'dsh-warm-standby'))

  const custom = resolveStateDir({
    env: { DSH_STANDBY_STATE_DIR: 'D:\\app-state', XDG_STATE_HOME: '/ignored' },
    platform: 'win32',
    homeDir: 'C:\\Users\\demo',
  })
  assert.equal(custom, path.resolve('D:\\app-state'))
})
