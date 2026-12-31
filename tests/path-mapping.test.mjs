import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  PathMappingError,
  PathMappingStore,
  PATH_MAPPING_FILE,
  PATH_MAPPING_SCHEMA,
  resolveWorkspacePathMappings,
} from '../src/path-mapping.js'

test('path mapping store creates, validates and persists an editable JSON config', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-path-mapping-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new PathMappingStore({ stateDir: path.join(root, 'receiver-state') })
  assert.equal(await store.readOrNull(), null)
  const initial = await store.ensure()
  assert.equal(initial.schema, PATH_MAPPING_SCHEMA)
  assert.deepEqual(initial.entries, [])
  assert.equal(await readFile(store.stateFile, 'utf8').then(text => JSON.parse(text).schema), PATH_MAPPING_SCHEMA)

  const saved = await store.write({
    entries: [
      {
        workspaceId: 'w1',
        title: 'Workspace one',
        sourcePath: 'C:\\source\\one',
        targetPath: 'C:\\target\\one',
      },
    ],
  })
  assert.equal(saved.entries.length, 1)
  assert.equal(saved.entries[0].targetPath, 'C:\\target\\one')
  const reread = await store.readOrNull()
  assert.equal(reread.entries[0].workspaceId, 'w1')

  await writeFile(store.stateFile, JSON.stringify({
    schema: PATH_MAPPING_SCHEMA,
    updatedAt: '2026-01-02T00:00:00.000Z',
    entries: [
      {
        workspaceId: 'w1',
        title: 'Workspace one edited by hand',
        sourcePath: 'C:\\source\\one',
        targetPath: 'C:\\target\\edited',
      },
    ],
  }, null, 2), 'utf8')
  const manual = await store.readOrNull()
  assert.equal(manual.entries[0].targetPath, 'C:\\target\\edited')

  await assert.rejects(
    () => store.write({ entries: [{ workspaceId: 'w1', targetPath: 'relative\\target' }] }),
    error => error instanceof PathMappingError && error.code === 'path_mapping_relative_target',
  )
  await assert.rejects(
    () => store.write({
      entries: [
        { workspaceId: 'w1', targetPath: 'C:\\target\\a' },
        { workspaceId: 'w1', targetPath: 'C:\\target\\b' },
      ],
    }),
    error => error instanceof PathMappingError && error.code === 'path_mapping_duplicate',
  )

  const brokenDir = path.join(root, 'broken')
  await mkdir(brokenDir, { recursive: true })
  await writeFile(path.join(brokenDir, PATH_MAPPING_FILE), 'not-json', 'utf8')
  const brokenStore = new PathMappingStore({ stateDir: brokenDir })
  await assert.rejects(
    () => brokenStore.readOrNull(),
    error => error instanceof PathMappingError && error.code === 'path_mapping_invalid',
  )
})

test('workspace path mapping distinguishes mapped, identity, unmapped and missing target modes', async () => {
  const existingTargets = new Set(['D:\\mapped-existing', 'X:\\same-path'])
  const existingSources = new Set(['X:\\same-path'])
  const workspaces = [
    { id: 'w1', title: 'Mapped existing', path: 'C:\\source\\a' },
    { id: 'w2', title: 'Mapped missing target', path: 'C:\\source\\b' },
    { id: 'w3', title: 'Identity', path: 'X:\\same-path' },
    { id: 'w4', title: 'Unmapped', path: 'C:\\source\\c' },
    { id: 'w5', title: 'No source path' },
    { id: 'w6', title: 'Excluded', path: 'C:\\source\\f' },
  ]
  const entries = [
    { workspaceId: 'w1', targetPath: 'D:\\mapped-existing' },
    { workspaceId: 'w2', targetPath: 'D:\\mapped-missing' },
    { workspaceId: 'w6', targetPath: '', excluded: true },
  ]
  const result = await resolveWorkspacePathMappings({
    workspaces,
    entries,
    targetExists: async target => existingTargets.has(target),
    sourcePathExists: async source => existingSources.has(source),
  })
  const modes = Object.fromEntries(result.items.map(item => [item.workspaceId, item.mode]))
  assert.equal(modes.w1, 'mapped')
  assert.equal(modes.w2, 'mapped_missing_target')
  assert.equal(modes.w3, 'identity')
  assert.equal(modes.w4, 'unmapped')
  assert.equal(modes.w5, 'missing_source_path')
  assert.equal(modes.w6, 'excluded')
  assert.equal(result.summary.total, 6)
  assert.equal(result.summary.mappedCount, 1)
  assert.equal(result.summary.identityCount, 1)
  assert.equal(result.summary.configuredCount, 2)
  assert.equal(result.summary.unresolvedCount, 2)
  assert.equal(result.summary.missingTargetCount, 1)
  assert.equal(result.summary.excludedCount, 1)
  assert.equal(result.items.find(item => item.workspaceId === 'w1').prefillTargetPath, 'D:\\mapped-existing')
  assert.equal(result.items.find(item => item.workspaceId === 'w2').prefillTargetPath, 'D:\\mapped-missing')
  assert.equal(result.items.find(item => item.workspaceId === 'w3').prefillTargetPath, 'X:\\same-path')
  assert.equal(result.items.find(item => item.workspaceId === 'w4').prefillTargetPath, 'C:\\source\\c')
  assert.equal(result.items.find(item => item.workspaceId === 'w5').prefillTargetPath, '')
})
