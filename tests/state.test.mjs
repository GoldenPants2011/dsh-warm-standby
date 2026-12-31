import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  BaselineError,
  BASELINE_SCHEMA,
  baselineFile,
  baselineMetadata,
  clearBaseline,
  readBaseline,
  resolveStateDir,
  saveBaseline,
} from '../src/state.js'

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-state-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function sampleManifest(home = 'C:\\demo-dsh') {
  return {
    schema: 'dsh-warm-standby/inventory-manifest@1',
    dsh: { home, profile: 'desktop', version: '0.4.1-alpha.1' },
    sessions: { count: 2, totalFrames: 7, totalBytes: 120 },
    attachments: {
      counts: {
        imageObjects: 2,
        imageBytes: 100,
        fileObjects: 1,
        fileBytes: 20,
        verifiedObjects: 3,
        invalidObjects: 0,
      },
    },
    workspace: { sha256: 'a'.repeat(64) },
    profile: { bundleCount: 4, sessionPresets: ['standard'] },
  }
}

test('saves, reads, summarizes and clears a local baseline atomically', async t => {
  const stateDir = await temporaryDirectory(t)
  assert.equal(await readBaseline(stateDir), null)
  const manifest = sampleManifest()
  const saved = await saveBaseline(stateDir, manifest)
  assert.equal(saved.schema, BASELINE_SCHEMA)
  assert.equal(Number.isNaN(Date.parse(saved.recordedAt)), false)
  const read = await readBaseline(stateDir)
  assert.deepEqual(read.manifest, manifest)
  assert.equal(read.recordedAt, saved.recordedAt)

  const metadata = baselineMetadata(read)
  assert.equal(metadata.exists, true)
  assert.equal(metadata.sessions.count, 2)
  assert.equal(metadata.sessions.totalFrames, 7)
  assert.equal(metadata.attachments.counts.verifiedObjects, 3)
  assert.equal(metadata.workspace.sha256, 'a'.repeat(64))
  assert.deepEqual(metadata.profile.sessionPresets, ['standard'])

  await clearBaseline(stateDir)
  assert.equal(await readBaseline(stateDir), null)
  await clearBaseline(stateDir)
})

test('rejects malformed and unsupported baseline files', async t => {
  const stateDir = await temporaryDirectory(t)
  const file = baselineFile(stateDir)
  await writeFile(file, '{broken', 'utf8')
  await assert.rejects(
    () => readBaseline(stateDir),
    error => error instanceof BaselineError && error.code === 'baseline_invalid',
  )
  await writeFile(file, JSON.stringify({ schema: 'other', recordedAt: new Date().toISOString(), manifest: {} }), 'utf8')
  await assert.rejects(
    () => readBaseline(stateDir),
    error => error instanceof BaselineError && error.code === 'baseline_schema_mismatch',
  )
  await writeFile(file, JSON.stringify({ schema: BASELINE_SCHEMA, recordedAt: new Date().toISOString() }), 'utf8')
  await assert.rejects(
    () => readBaseline(stateDir),
    error => error instanceof BaselineError && error.code === 'baseline_invalid',
  )
})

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
