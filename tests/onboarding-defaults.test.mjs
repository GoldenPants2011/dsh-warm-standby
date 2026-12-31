import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  defaultDisplayName,
  detectOnboardingDefaults,
} from '../src/onboarding-defaults.js'

test('onboarding display names are normalized and safely bounded', () => {
  assert.equal(defaultDisplayName('  Work   PC  '), 'Work PC')
  assert.equal(defaultDisplayName(''), 'DSH 暖备终端')
  assert.equal(defaultDisplayName('x'.repeat(100)), 'DSH 暖备终端')
  assert.equal(defaultDisplayName('A\u0000B'), 'A B')
})

test('onboarding defaults detect DSH paths without running PowerShell when disabled', async () => {
  let discovered = 0
  const defaults = await detectOnboardingDefaults({
    env: {
      DSH_HOME: path.join(os.tmpdir(), 'fixture-dsh-home'),
      DSH_PROFILE: 'work',
    },
    homeDir: path.join(os.tmpdir(), 'fixture-user'),
    hostname: 'Studio PC',
    detectExecutable: false,
    discoverExecutable: async () => { discovered += 1; return null },
  })
  assert.equal(defaults.displayName, 'Studio PC')
  assert.equal(defaults.dshHome, path.resolve(path.join(os.tmpdir(), 'fixture-dsh-home')))
  assert.equal(defaults.profile, 'work')
  assert.equal(defaults.dshExecutable, null)
  assert.equal(defaults.executableDetected, false)
  assert.equal(discovered, 0)

  const fallback = await detectOnboardingDefaults({
    env: {},
    homeDir: path.join(os.tmpdir(), 'fallback-user'),
    hostname: 'Fallback PC',
    detectExecutable: false,
  })
  assert.equal(fallback.dshHome, path.join(path.resolve(os.tmpdir(), 'fallback-user'), '.dsh'))
  assert.equal(fallback.profile, 'desktop')
  assert.equal(fallback.dshExecutable, null)
})

test('onboarding defaults can discover a DSH executable and prefer explicit environment paths', async () => {
  const fakeExecutable = path.resolve(os.tmpdir(), 'fixture-dsh', 'DeepSeek Harness.exe')
  const discovered = await detectOnboardingDefaults({
    env: {},
    homeDir: os.tmpdir(),
    hostname: 'Discovery PC',
    detectExecutable: true,
    discoverExecutable: async () => fakeExecutable,
  })
  assert.equal(discovered.dshExecutable, fakeExecutable)
  assert.equal(discovered.executableDetected, true)

  let called = 0
  const explicit = await detectOnboardingDefaults({
    env: { DSH_NODE_EXECUTABLE: fakeExecutable },
    homeDir: os.tmpdir(),
    hostname: 'Explicit PC',
    detectExecutable: true,
    discoverExecutable: async () => { called += 1; return path.join(os.tmpdir(), 'other.exe') },
  })
  assert.equal(explicit.dshExecutable, fakeExecutable)
  assert.equal(explicit.executableDetected, true)
  assert.equal(called, 0)
})
