import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  archiveWorkspaceFilesApplyRecord,
  applyWorkspaceFilePlan,
  buildWorkspaceFileApplyPlan,
  WorkspaceFilesApplyError,
} from '../src/workspace-files-apply.js'

function digest(text) {
  return createHash('sha256').update(Buffer.from(text)).digest('hex')
}

function fileEntry(relativePath, content) {
  return { relativePath, sizeBytes: Buffer.byteLength(content), sha256: digest(content) }
}

async function createFixture(root) {
  const stateDir = path.join(root, 'receiver-state')
  const objectsRoot = path.join(stateDir, 'workspace-files-staging', 'objects')
  const targetDir = path.join(root, 'target-workspace')
  await mkdir(path.join(objectsRoot), { recursive: true })
  await mkdir(targetDir, { recursive: true })
  const files = [
    { ...fileEntry('same.txt', 'same'), content: 'same' },
    { ...fileEntry('change.txt', 'new-content'), content: 'new-content' },
    { ...fileEntry('add.txt', 'new-file'), content: 'new-file' },
    { ...fileEntry('same-size.txt', 'bbbb'), content: 'bbbb' },
  ]
  for (const file of files) {
    const objectFile = path.join(objectsRoot, file.sha256.slice(0, 2), file.sha256)
    await mkdir(path.dirname(objectFile), { recursive: true })
    await writeFile(objectFile, file.content)
  }
  await writeFile(path.join(targetDir, 'same.txt'), 'same')
  await writeFile(path.join(targetDir, 'change.txt'), 'old')
  await writeFile(path.join(targetDir, 'same-size.txt'), 'aaaa')
  const manifest = {
    schema: 'dsh-warm-standby/workspace-files-manifest@1',
    generatedAt: '2026-01-02T00:00:00.000Z',
    policy: { name: 'warm-standby-default-safe-v1', largeDirBytes: 1024 },
    selectedOptionals: [],
    workspaces: [
      {
        workspaceId: 'w1',
        title: 'Workspace one',
        files: files.map(({ relativePath, sizeBytes, sha256 }) => ({ relativePath, sizeBytes, sha256 })),
      },
    ],
    summary: { workspaceCount: 1, fileCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0), uniqueObjects: files.length },
  }
  await writeFile(path.join(stateDir, 'workspace-files-staging-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/workspace-files-staging@1',
    updatedAt: '2026-01-02T00:00:00.000Z',
    manifest,
    summary: manifest.summary,
  }, null, 2))
  const mappingView = {
    workspaces: [{ workspaceId: 'w1', title: 'Workspace one', mode: 'mapped', targetPath: targetDir }],
  }
  return { stateDir, objectsRoot, targetDir, manifest, mappingView, files }
}

test('workspace apply plan reports add, overwrite, unchanged and never writes target files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-apply-plan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const plan = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    objectsRoot: fixture.objectsRoot,
    mappingView: fixture.mappingView,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(plan.schema, 'dsh-warm-standby/workspace-files-apply-plan@1')
  assert.equal(plan.ok, true)
  assert.equal(plan.summary.workspaces, 1)
  assert.equal(plan.summary.files, 4)
  assert.equal(plan.summary.add.files, 1)
  assert.equal(plan.summary.overwrite.files, 2)
  assert.equal(plan.summary.unchanged.files, 1)
  assert.equal(plan.summary.missingObjects, 0)
  assert.equal(plan.generatedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(await readFile(path.join(fixture.targetDir, 'change.txt'), 'utf8'), 'old')
  assert.equal(await readFile(path.join(fixture.targetDir, 'same-size.txt'), 'utf8'), 'aaaa')
  await assert.rejects(stat(path.join(fixture.targetDir, 'add.txt')), { code: 'ENOENT' })
  assert.match(plan.note, /不写入/)
})

test('workspace apply plan skips target-excluded workspaces instead of blocking', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-apply-plan-excluded-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const plan = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    objectsRoot: fixture.objectsRoot,
    collectOperations: true,
    mappingView: {
      workspaces: [{ workspaceId: 'w1', title: 'Workspace one', mode: 'excluded', excluded: true, targetPath: null }],
    },
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.blockers.length, 0)
  assert.equal(plan.summary.workspaces, 0)
  assert.equal(plan.summary.files, 0)
  assert.equal(plan.summary.excludedWorkspaces, 1)
  assert.deepEqual(plan.excludedWorkspaces, [{ workspaceId: 'w1', title: 'Workspace one' }])
  assert.deepEqual(plan.operations, [])
})

test('workspace apply plan reports missing objects, missing mapping, missing target root and conflicts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-apply-plan-block-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  const addFile = fixture.files.find(file => file.relativePath === 'add.txt')
  await rm(path.join(fixture.objectsRoot, addFile.sha256.slice(0, 2), addFile.sha256))
  const missingObject = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    objectsRoot: fixture.objectsRoot,
    mappingView: fixture.mappingView,
  })
  assert.equal(missingObject.ok, false)
  assert.equal(missingObject.summary.missingObjects, 1)
  assert.ok(missingObject.blockers.some(item => item.code === 'workspace_files_object_missing'))
  const addObject = path.join(fixture.objectsRoot, addFile.sha256.slice(0, 2), addFile.sha256)
  await mkdir(path.dirname(addObject), { recursive: true })
  await writeFile(addObject, addFile.content)

  const missingMapping = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    mappingView: { workspaces: [] },
  })
  assert.equal(missingMapping.ok, false)
  assert.ok(missingMapping.blockers.some(item => item.code === 'workspace_files_mapping_unresolved'))

  const missingRoot = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    mappingView: { workspaces: [{ workspaceId: 'w1', title: 'Workspace one', mode: 'mapped', targetPath: path.join(root, 'missing-target') }] },
  })
  assert.equal(missingRoot.ok, false)
  assert.ok(missingRoot.blockers.some(item => item.code === 'workspace_files_target_root_missing'))

  await mkdir(path.join(fixture.targetDir, 'add.txt'), { recursive: true })
  const conflict = await buildWorkspaceFileApplyPlan({
    stateDir: fixture.stateDir,
    objectsRoot: fixture.objectsRoot,
    mappingView: fixture.mappingView,
  })
  assert.equal(conflict.ok, false)
  assert.ok(conflict.blockers.some(item => item.code === 'workspace_files_target_conflict'))

  await assert.rejects(
    () => buildWorkspaceFileApplyPlan({
      stagingState: { schema: 'other' },
      mappingView: fixture.mappingView,
    }),
    error => error instanceof WorkspaceFilesApplyError,
  )
})

test('workspace file apply backs up overwritten files, writes adds, verifies and rolls forward only after confirmation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-apply-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  await writeFile(path.join(fixture.targetDir, 'target-only.txt'), 'keep me')
  await writeFile(path.join(fixture.stateDir, 'activation-backup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/activation-backup@1',
    createdAt: '2026-01-02T00:00:00.000Z',
    backupName: 'dsh-test',
  }))
  const backupsRoot = path.join(root, 'backups')
  const probe = async () => ({ dshProcessCount: 0 })
  await assert.rejects(
    () => applyWorkspaceFilePlan({
      stateDir: fixture.stateDir,
      mappingView: fixture.mappingView,
      objectsRoot: fixture.objectsRoot,
      backupsRoot,
      probe,
    }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'workspace_files_apply_confirmation_required',
  )
  await assert.rejects(
    () => applyWorkspaceFilePlan({
      stateDir: fixture.stateDir,
      mappingView: fixture.mappingView,
      objectsRoot: fixture.objectsRoot,
      backupsRoot,
      probe: async () => ({ dshProcessCount: 1 }),
      confirm: true,
    }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'target_dsh_running',
  )
  assert.equal(await readFile(path.join(fixture.targetDir, 'change.txt'), 'utf8'), 'old')

  const record = await applyWorkspaceFilePlan({
    stateDir: fixture.stateDir,
    mappingView: fixture.mappingView,
    objectsRoot: fixture.objectsRoot,
    backupsRoot,
    probe,
    confirm: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(record.addedFiles, 1)
  assert.equal(record.overwrittenFiles, 2)
  assert.equal(record.unchangedFiles, 1)
  assert.equal(record.bytesWritten, Buffer.byteLength('new-file') + Buffer.byteLength('new-content') + Buffer.byteLength('bbbb'))
  assert.equal(await readFile(path.join(fixture.targetDir, 'add.txt'), 'utf8'), 'new-file')
  assert.equal(await readFile(path.join(fixture.targetDir, 'change.txt'), 'utf8'), 'new-content')
  assert.equal(await readFile(path.join(fixture.targetDir, 'same-size.txt'), 'utf8'), 'bbbb')
  assert.equal(await readFile(path.join(fixture.targetDir, 'same.txt'), 'utf8'), 'same')
  assert.equal(await readFile(path.join(fixture.targetDir, 'target-only.txt'), 'utf8'), 'keep me')
  const backupDir = path.join(backupsRoot, 'workspace-files', '2026-01-02T03-04-05-000Z', 'w1')
  assert.equal(await readFile(path.join(backupDir, 'change.txt'), 'utf8'), 'old')
  assert.equal(await readFile(path.join(backupDir, 'same-size.txt'), 'utf8'), 'aaaa')
  assert.deepEqual(JSON.parse(await readFile(path.join(fixture.stateDir, 'workspace-files-apply-run.json'), 'utf8')).addedFiles, 1)
  const repeat = await applyWorkspaceFilePlan({
    stateDir: fixture.stateDir,
    mappingView: fixture.mappingView,
    objectsRoot: fixture.objectsRoot,
    backupsRoot,
    probe,
    confirm: true,
    now: new Date('2026-01-02T03:05:00.000Z'),
  })
  assert.equal(repeat.addedFiles, 0)
  assert.equal(repeat.overwrittenFiles, 0)
  assert.equal(repeat.unchangedFiles, 4)
})

test('workspace write record can be archived back to preparation without restoring target files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-apply-rewind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixture = await createFixture(root)
  await writeFile(path.join(fixture.stateDir, 'activation-backup.json'), JSON.stringify({
    schema: 'dsh-warm-standby/activation-backup@1',
    createdAt: '2026-01-02T00:00:00.000Z',
    backupName: 'dsh-test',
  }))
  const backupsRoot = path.join(root, 'backups')
  const probe = async () => ({ dshProcessCount: 0 })
  await applyWorkspaceFilePlan({
    stateDir: fixture.stateDir,
    mappingView: fixture.mappingView,
    objectsRoot: fixture.objectsRoot,
    backupsRoot,
    probe,
    confirm: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  const recordFile = path.join(fixture.stateDir, 'workspace-files-apply-run.json')
  const originalRecord = await readFile(recordFile, 'utf8')
  await assert.rejects(
    () => archiveWorkspaceFilesApplyRecord({ stateDir: fixture.stateDir }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'workspace_files_rewind_confirmation_required',
  )
  await assert.rejects(
    () => archiveWorkspaceFilesApplyRecord({
      stateDir: fixture.stateDir,
      confirm: true,
      probe: async () => ({ dshProcessCount: 1 }),
    }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'target_dsh_running',
  )
  await writeFile(path.join(fixture.stateDir, 'activation-apply-run.json'), '{}', 'utf8')
  await assert.rejects(
    () => archiveWorkspaceFilesApplyRecord({ stateDir: fixture.stateDir, confirm: true, probe }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'workspace_files_rewind_activation_applied',
  )
  await rm(path.join(fixture.stateDir, 'activation-apply-run.json'))
  const result = await archiveWorkspaceFilesApplyRecord({
    stateDir: fixture.stateDir,
    confirm: true,
    probe,
    now: new Date('2026-01-02T03:06:00.000Z'),
  })
  assert.equal(result.schema, 'dsh-warm-standby/workspace-files-rewind-result@1')
  assert.equal(result.archivedFile, 'workspace-files-apply-run.json')
  assert.match(result.archiveName, /^2026-01-02T03-06-00-000Z-/)
  await assert.rejects(stat(recordFile), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(result.archiveDir, 'workspace-files-apply-run.json'), 'utf8'), originalRecord)
  const metadata = JSON.parse(await readFile(path.join(result.archiveDir, 'reset.json'), 'utf8'))
  assert.equal(metadata.schema, 'dsh-warm-standby/workspace-files-rewind@1')
  assert.equal(metadata.archivedAt, '2026-01-02T03:06:00.000Z')
  assert.equal(await readFile(path.join(fixture.targetDir, 'change.txt'), 'utf8'), 'new-content')
  assert.equal(
    await readFile(path.join(backupsRoot, 'workspace-files', '2026-01-02T03-04-05-000Z', 'w1', 'change.txt'), 'utf8'),
    'old',
  )
  assert.equal(metadata.reason.includes('不恢复已写入的目标工作区文件'), true)
  await assert.rejects(
    () => archiveWorkspaceFilesApplyRecord({ stateDir: fixture.stateDir, confirm: true, probe }),
    error => error instanceof WorkspaceFilesApplyError && error.code === 'workspace_files_rewind_record_missing',
  )
})
