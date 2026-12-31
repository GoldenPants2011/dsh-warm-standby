import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { scanWorkspaceFiles, WORKSPACE_EXCLUSION_POLICY } from '../src/workspace-files.js'

async function createWorkspace(root) {
  const workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(workspace, '_work', 'models'), { recursive: true })
  await mkdir(path.join(workspace, 'bigdir'), { recursive: true })
  await mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(path.join(workspace, '.git'), { recursive: true })
  await mkdir(path.join(workspace, 'build'), { recursive: true })
  await mkdir(path.join(workspace, '.cache'), { recursive: true })
  await mkdir(path.join(workspace, 'tmp'), { recursive: true })
  await mkdir(path.join(workspace, '.venv', 'lib'), { recursive: true })
  await writeFile(path.join(workspace, 'README.md'), 'readme\n')
  await writeFile(path.join(workspace, 'notes.txt'), 'notes\n')
  await writeFile(path.join(workspace, 'src', 'app.js'), 'export const app = 1\n')
  await writeFile(path.join(workspace, '.env'), 'SECRET=never-read\n')
  await writeFile(path.join(workspace, 'src', '.env.local'), 'SECRET=never-read\n')
  await writeFile(path.join(workspace, 'id_rsa'), 'private key\n')
  await writeFile(path.join(workspace, '_work', 'models', 'model.bin'), Buffer.alloc(32, 1))
  await writeFile(path.join(workspace, 'bigdir', 'blob.bin'), Buffer.alloc(128, 2))
  await writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module\n')
  await writeFile(path.join(workspace, '.git', 'config'), 'git\n')
  await writeFile(path.join(workspace, 'build', 'out.bin'), 'build\n')
  await writeFile(path.join(workspace, '.cache', 'data'), 'cache\n')
  await writeFile(path.join(workspace, 'tmp', 'a.log'), 'tmp\n')
  await writeFile(path.join(workspace, '.venv', 'lib', 'x.py'), 'venv\n')
  return workspace
}

test('full mirror plan includes gitignored, dependency, build, cache and credential files while _work stays opt-in', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const workspaces = [{ id: 'w1', title: 'Workspace one', path: workspace }]
  const plan = await scanWorkspaceFiles({ workspaces })

  assert.equal(plan.ok, true)
  assert.equal(plan.policy.name, WORKSPACE_EXCLUSION_POLICY)
  assert.equal(plan.totals.workspaces, 1)
  assert.equal(plan.totals.includedFiles, 13)
  assert.equal(plan.totals.includedBytes, 242)
  assert.equal(plan.totals.optionalDirectories, 1)
  assert.equal(plan.totals.optionalFiles, 1)
  assert.equal(plan.totals.optionalBytes, 32)
  assert.equal(plan.totals.selectedOptionalDirectories, 0)
  const item = plan.workspaces[0]
  const optional = Object.fromEntries(item.optionalDirectories.map(entry => [entry.name, entry]))
  assert.equal(optional._work.reason, 'work_directory')
  assert.equal(optional._work.selected, false)
  assert.ok(item.optionalDirectories.every(entry => entry.key.startsWith('w1::')))
  assert.deepEqual(item.excludedCounts, {})
  assert.equal(JSON.stringify(plan).includes('never-read'), false)

  const detailed = await scanWorkspaceFiles({ workspaces, collectFiles: true })
  const includedPaths = detailed.workspaces[0].files.map(file => file.relativePath)
  for (const relativePath of [
    '.env',
    'src/.env.local',
    'id_rsa',
    'node_modules/pkg/index.js',
    'build/out.bin',
    '.cache/data',
    'tmp/a.log',
    '.venv/lib/x.py',
    '.git/config',
    'bigdir/blob.bin',
  ]) {
    assert.ok(includedPaths.includes(relativePath), `${relativePath} should be included`)
  }
  assert.equal(includedPaths.includes('_work/models/model.bin'), false)
})

test('selecting _work includes it and the workspace key format is preserved', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-workspace-files-opt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await createWorkspace(root)
  const workspaces = [{ id: 'w1', title: 'Workspace one', path: workspace }]
  const plan = await scanWorkspaceFiles({
    workspaces,
    selectedOptionals: ['w1::_work', 'w1::bigdir'],
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.totals.includedFiles, 14)
  assert.equal(plan.totals.selectedOptionalDirectories, 1)
  assert.equal(plan.totals.selectedOptionalFiles, 1)
  const item = plan.workspaces[0]
  assert.ok(item.optionalDirectories.every(entry => entry.selected === true))
  assert.equal(item.includedFiles, 14)

  const excluded = await scanWorkspaceFiles({
    workspaces,
    excludedWorkspaceIds: ['w1'],
  })
  assert.equal(excluded.totals.excludedWorkspaces, 1)
  assert.equal(excluded.totals.includedFiles, 0)
  assert.equal(excluded.workspaces[0].excluded, true)

  const limited = await scanWorkspaceFiles({ workspaces, maxFiles: 1 })
  assert.equal(limited.ok, false)
  assert.equal(limited.fileLimitExceeded, true)
})
