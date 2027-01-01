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
  deriveLocalTargetPathEntries,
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
  assert.equal(result.items.find(item => item.workspaceId === 'w4').prefillTargetPath, '')
  assert.equal(result.items.find(item => item.workspaceId === 'w5').prefillTargetPath, '')
})

test('path mapping does not prefill active-node paths that do not exist on the standby', async () => {
  const result = await resolveWorkspacePathMappings({
    workspaces: [
      { id: 'w1', title: 'Workspace A', path: 'D:\\Active\\WorkspaceA' },
      { id: 'w2', title: 'default-workspace', path: 'D:\\default-workspace' },
    ],
    entries: [],
    targetExists: async () => false,
    sourcePathExists: async () => false,
  })
  const w1 = result.items.find(item => item.workspaceId === 'w1')
  const w2 = result.items.find(item => item.workspaceId === 'w2')
  assert.equal(w1.mode, 'unmapped')
  assert.equal(w1.targetPath, null)
  assert.equal(w1.prefillTargetPath, '')
  assert.equal(w2.mode, 'unmapped')
  assert.equal(w2.targetPath, null)
  assert.equal(w2.prefillTargetPath, '')
  assert.equal(result.summary.unresolvedCount, 2)
})

test('standby-local targets derived from the DSH registry fill blanks without overriding explicit mappings', async () => {
  const workspaces = [
    { id: 'w1', title: 'Workspace A', path: 'D:\\Active\\WorkspaceA' },
    { id: 'w2', title: 'default-workspace', path: 'D:\\Active\\default-workspace' },
    { id: 'w3', title: 'Workspace C', path: 'D:\\Active\\WorkspaceC' },
  ]
  const localWorkspaces = [
    { id: 'w1', title: 'Workspace A', path: 'F:\\Local\\WorkspaceA' },
    { id: 'w2', title: 'default-workspace', path: 'D:\\Local\\default-workspace' },
    { id: 'w3', title: 'Workspace C', path: 'G:\\Local\\WorkspaceC' },
    { id: 'w4', title: 'Workspace D', path: 'F:\\Local\\OnlyHere' },
  ]
  const derivedEntries = deriveLocalTargetPathEntries({ workspaces, localWorkspaces })
  assert.deepEqual(derivedEntries.map(item => [item.workspaceId, item.targetPath]), [
    ['w1', 'F:\\Local\\WorkspaceA'],
    ['w2', 'D:\\Local\\default-workspace'],
    ['w3', 'G:\\Local\\WorkspaceC'],
  ])
  assert.equal(derivedEntries.some(item => item.workspaceId === 'w4'), false)

  const existingTargets = new Set([
    'C:\\explicit-a',
    'D:\\Local\\default-workspace',
    'G:\\Local\\WorkspaceC',
  ])
  const result = await resolveWorkspacePathMappings({
    workspaces,
    entries: [{ workspaceId: 'w1', targetPath: 'C:\\explicit-a' }],
    derivedEntries,
    // The active paths exist on this machine too, but a configured or derived
    // standby-local target must win over identity mapping.
    targetExists: async target => existingTargets.has(target),
    sourcePathExists: async () => true,
  })
  const byId = Object.fromEntries(result.items.map(item => [item.workspaceId, item]))
  assert.equal(byId.w1.mode, 'mapped')
  assert.equal(byId.w1.targetPath, 'C:\\explicit-a')
  assert.equal(byId.w1.configuredTargetPath, 'C:\\explicit-a')
  assert.equal(byId.w2.mode, 'mapped')
  assert.equal(byId.w2.configuredTargetPath, null)
  assert.equal(byId.w2.derivedTargetPath, 'D:\\Local\\default-workspace')
  assert.equal(byId.w2.targetPath, 'D:\\Local\\default-workspace')
  assert.equal(byId.w2.prefillTargetPath, 'D:\\Local\\default-workspace')
  assert.equal(byId.w3.mode, 'mapped')
  assert.equal(result.summary.configuredCount, 1)
  assert.equal(result.summary.derivedCount, 3)
  assert.equal(result.summary.mappedCount, 3)

  const missing = await resolveWorkspacePathMappings({
    workspaces,
    entries: [],
    derivedEntries,
    targetExists: async () => false,
    sourcePathExists: async () => true,
  })
  assert.equal(missing.items.every(item => item.mode === 'mapped_missing_target'), true)
})
