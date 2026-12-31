import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  describeStandbyPaths,
  resolveStandbyPaths,
  saveStandbyPathsConfig,
  StandbyPathsError,
  standbyPathDefinitions,
} from '../src/standby-paths.js'

test('lists default warm-standby directories for source and target', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-warm-standby-paths-default')
  const source = resolveStandbyPaths({ stateDir: root, side: 'source' })
  assert.deepEqual(source.entries.map(entry => entry.key), ['logsDir'])
  assert.equal(source.effective.logsDir, path.join(root, 'logs'))
  const target = resolveStandbyPaths({ stateDir: root, side: 'target' })
  assert.deepEqual(target.entries.map(entry => entry.key), [
    'stagingDir',
    'stagingBatchesDir',
    'logsDir',
    'profileStagingDir',
    'workspaceFilesStagingDir',
    'activationPreviewDir',
    'activationBackupsDir',
  ])
  assert.equal(target.effective.stagingDir, path.join(root, 'staging'))
  assert.equal(target.effective.activationBackupsDir, path.join(root, 'activation-backups'))
  assert.equal(standbyPathDefinitions('target').length, 7)
  const cli = resolveStandbyPaths({
    stateDir: root,
    side: 'target',
    stagingDirOverride: path.join(root, 'custom-staging-cli'),
  })
  assert.equal(cli.effective.stagingDir, path.join(root, 'custom-staging-cli'))
  assert.equal(cli.entries.find(entry => entry.key === 'stagingDir').origin, 'cli')
})

test('persists configurable warm-standby directories and validates overrides', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-paths-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'receiver-state')
  const customLogs = path.join(root, 'custom', 'logs')
  const customStaging = path.join(root, 'custom', 'staging')
  await mkdir(customLogs, { recursive: true })
  await mkdir(customStaging, { recursive: true })
  const saved = await saveStandbyPathsConfig({
    stateDir,
    side: 'target',
    updates: { logsDir: customLogs, stagingDir: customStaging },
  })
  assert.equal(saved.effective.logsDir, customLogs)
  assert.equal(saved.effective.stagingDir, customStaging)
  assert.equal(saved.entries.find(entry => entry.key === 'logsDir').origin, 'config')
  const reloaded = resolveStandbyPaths({ stateDir, side: 'target' })
  assert.equal(reloaded.effective.logsDir, customLogs)
  assert.equal(reloaded.effective.stagingDir, customStaging)
  const described = describeStandbyPaths(reloaded)
  assert.equal(described.entries.find(entry => entry.key === 'logsDir').exists, true)
  assert.equal(described.configFile, path.join(stateDir, 'paths.json'))

  await assert.rejects(
    () => saveStandbyPathsConfig({ stateDir, side: 'target', updates: { logsDir: 'relative/path' } }),
    error => error instanceof StandbyPathsError && error.code === 'standby_path_not_absolute',
  )
  await assert.rejects(
    () => saveStandbyPathsConfig({ stateDir, side: 'target', updates: { logsDir: 'C:\\' } }),
    error => error instanceof StandbyPathsError && error.code === 'standby_path_is_root',
  )
  await assert.rejects(
    () => saveStandbyPathsConfig({ stateDir, side: 'target', updates: { logsDir: customStaging } }),
    error => error instanceof StandbyPathsError && error.code === 'standby_path_overlap',
  )
  await assert.rejects(
    () => saveStandbyPathsConfig({ stateDir, side: 'source', updates: { stagingDir: customStaging } }),
    error => error instanceof StandbyPathsError && error.code === 'standby_path_unknown_key',
  )
  const cleared = await saveStandbyPathsConfig({ stateDir, side: 'target', updates: { logsDir: '' } })
  assert.equal(cleared.effective.logsDir, path.join(stateDir, 'logs'))
  assert.equal(cleared.entries.find(entry => entry.key === 'logsDir').origin, 'default')
})
