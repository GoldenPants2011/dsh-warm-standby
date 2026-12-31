import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildWorkspaceRegistryPreview,
  rewriteWorkspaceRegistryPaths,
  WorkspaceRegistryError,
} from '../src/workspace-registry.js'

function fixtureRegistry() {
  return {
    unit: 'workspace',
    global: {
      workspaceIds: ['w1', 'w2'],
      defaultWorkspaceId: 'w1',
      archivedSessionIds: ['session-s1', 'session-s2'],
      pinnedSessionIds: ['session-s2', 'other'],
    },
    tables: {
      workspaces: {
        w1: { title: 'Workspace one', defaultEnvironmentId: 'e1', sessionIds: ['session-s1'] },
        w2: { title: 'Workspace two', defaultEnvironmentId: 'e2', sessionIds: ['session-s2'] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: 'C:\\source\\w1' }] },
        e2: { resources: [{ kind: 'dir', path: 'C:\\source\\w2' }] },
      },
    },
  }
}

test('rewrites workspace registry directory paths using resolved mappings', () => {
  const registry = fixtureRegistry()
  const result = rewriteWorkspaceRegistryPaths({
    registry,
    workspaces: [
      { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
      { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
    ],
    mappingItems: [
      { workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' },
      { workspaceId: 'w2', mode: 'identity', targetPath: 'C:\\source\\w2' },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.registry.tables.environments.e1.resources[0].path, 'D:\\target\\w1')
  assert.equal(result.registry.tables.environments.e2.resources[0].path, 'C:\\source\\w2')
  assert.equal(registry.tables.environments.e1.resources[0].path, 'C:\\source\\w1')
  assert.deepEqual(result.summary, {
    totalWorkspaces: 2,
    mappedWorkspaces: 2,
    excludedWorkspaces: 0,
    unresolvedWorkspaces: 0,
  })
  assert.deepEqual(result.registry.global.workspaceIds, ['w1', 'w2'])
  assert.deepEqual(result.registry.global.archivedSessionIds, ['session-s1', 'session-s2'])
})

test('excluded workspaces are removed with their environments and global session references', () => {
  const result = rewriteWorkspaceRegistryPaths({
    registry: fixtureRegistry(),
    workspaces: [
      { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
      { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
    ],
    mappingItems: [
      { workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' },
      { workspaceId: 'w2', mode: 'excluded', targetPath: null },
    ],
    sessions: [
      { id: 's2', header: { id: 'session-s2', cwd: 'C:\\source\\w2\\sub' } },
      { id: 'stale', header: { id: 'session-stale', cwd: 'C:\\source\\w2' } },
      { id: 'other', header: { id: 'session-other', cwd: 'C:\\elsewhere' } },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.registry.tables.workspaces.w2, undefined)
  assert.equal(result.registry.tables.workspaces.w1.title, 'Workspace one')
  assert.equal(result.registry.tables.environments.e2, undefined)
  assert.equal(result.registry.tables.environments.e1.resources[0].path, 'D:\\target\\w1')
  assert.deepEqual(result.registry.global.workspaceIds, ['w1'])
  assert.deepEqual(result.registry.global.archivedSessionIds, ['session-s1'])
  assert.deepEqual(result.registry.global.pinnedSessionIds, ['other'])
  assert.deepEqual(result.summary, {
    totalWorkspaces: 2,
    mappedWorkspaces: 1,
    excludedWorkspaces: 1,
    unresolvedWorkspaces: 0,
  })
  assert.equal(fixtureRegistry().tables.workspaces.w2.title, 'Workspace two')
})

test('refuses to exclude the default workspace or every workspace', () => {
  const defaultExcluded = rewriteWorkspaceRegistryPaths({
    registry: fixtureRegistry(),
    workspaces: [
      { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
      { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
    ],
    mappingItems: [
      { workspaceId: 'w1', mode: 'excluded', targetPath: null },
      { workspaceId: 'w2', mode: 'mapped', targetPath: 'D:\\target\\w2' },
    ],
  })
  assert.equal(defaultExcluded.ok, false)
  assert.ok(defaultExcluded.blockers.some(item => item.code === 'workspace_registry_excluded_default_workspace'))
  assert.equal(defaultExcluded.registry.global.defaultWorkspaceId, 'w1')

  const allExcluded = rewriteWorkspaceRegistryPaths({
    registry: fixtureRegistry(),
    workspaces: [
      { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
      { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
    ],
    mappingItems: [
      { workspaceId: 'w1', mode: 'excluded', targetPath: null },
      { workspaceId: 'w2', mode: 'excluded', targetPath: null },
    ],
  })
  assert.equal(allExcluded.ok, false)
  assert.ok(allExcluded.blockers.some(item => item.code === 'workspace_registry_no_remaining_workspaces'))
  assert.deepEqual(Object.keys(allExcluded.registry.tables.workspaces), [])
})

test('leaves unresolved mappings visible and rejects unsupported registry shapes', () => {
  const unresolved = rewriteWorkspaceRegistryPaths({
    registry: fixtureRegistry(),
    workspaces: [
      { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
      { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
    ],
    mappingItems: [
      { workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' },
      { workspaceId: 'w2', mode: 'unmapped', targetPath: null },
    ],
  })
  assert.equal(unresolved.ok, false)
  assert.equal(unresolved.summary.mappedWorkspaces, 1)
  assert.equal(unresolved.summary.unresolvedWorkspaces, 1)
  assert.ok(unresolved.blockers.some(item => item.code === 'workspace_registry_mapping_unresolved'))

  const twoDirectories = fixtureRegistry()
  twoDirectories.tables.environments.e1.resources.push({ kind: 'dir', path: 'C:\\source\\w1b' })
  const unsupported = rewriteWorkspaceRegistryPaths({
    registry: twoDirectories,
    workspaces: [{ id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' }],
    mappingItems: [{ workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' }],
  })
  assert.equal(unsupported.ok, false)
  assert.ok(unsupported.blockers.some(item => item.code === 'workspace_registry_environment_unsupported'))

  const mismatch = rewriteWorkspaceRegistryPaths({
    registry: fixtureRegistry(),
    workspaces: [{ id: 'w1', title: 'Workspace one', path: 'C:\\different\\source' }],
    mappingItems: [{ workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' }],
  })
  assert.equal(mismatch.ok, false)
  assert.ok(mismatch.blockers.some(item => item.code === 'workspace_registry_source_path_mismatch'))
})

test('builds a mapped preview only from a hash-verified staged workspace registry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-registry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stagingDir = path.join(root, 'staging')
  await mkdir(path.join(stagingDir, 'storages'), { recursive: true })
  const text = JSON.stringify(fixtureRegistry(), null, 2)
  const file = path.join(stagingDir, 'storages', 'workspace.json')
  await writeFile(file, text, 'utf8')
  const receiver = {
    stagingPath: relative => path.join(stagingDir, ...relative.split('/')),
  }
  const stagingState = {
    manifest: {
      workspace: {
        sha256: createHash('sha256').update(text).digest('hex'),
        sizeBytes: Buffer.byteLength(text),
        workspaces: [
          { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
          { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
        ],
      },
    },
  }
  const mappingView = {
    workspaces: [
      { workspaceId: 'w1', mode: 'mapped', targetPath: 'D:\\target\\w1' },
      { workspaceId: 'w2', mode: 'mapped', targetPath: 'D:\\target\\w2' },
    ],
  }
  const preview = await buildWorkspaceRegistryPreview({ receiver, stagingState, mappingView })
  assert.equal(preview.ok, true)
  assert.equal(preview.sourceSha256, stagingState.manifest.workspace.sha256)
  assert.equal(preview.registry.tables.environments.e2.resources[0].path, 'D:\\target\\w2')

  stagingState.manifest.workspace.sha256 = '0'.repeat(64)
  await assert.rejects(
    () => buildWorkspaceRegistryPreview({ receiver, stagingState, mappingView }),
    error => error instanceof WorkspaceRegistryError && error.code === 'workspace_registry_hash_mismatch',
  )
  await rm(file, { force: true })
  await assert.rejects(
    () => buildWorkspaceRegistryPreview({ receiver, stagingState, mappingView }),
    error => error instanceof WorkspaceRegistryError && error.code === 'workspace_registry_file_missing',
  )
})
