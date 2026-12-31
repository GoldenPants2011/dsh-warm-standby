import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectTargetPreflight, compareProfiles } from '../src/activation-preflight.js'
import { PathMappingStore } from '../src/path-mapping.js'
import { createInitialRoleState } from '../src/role-state.js'
import { workspaceManifestFingerprint } from '../src/workspace-files-sync.js'

const sourceProfile = {
  name: 'desktop',
  dshVersion: '0.4.1-alpha.1',
  bundles: [
    { name: '@deepseek-ai/dsh-base', installedVersion: null },
    { name: '@deepseek-ai/dsh-web-app', installedVersion: null },
    { name: '@deepseek-ai/dsh-desktop-host', installedVersion: null },
    { name: 'extra-bundle', installedVersion: '1.0.0' },
  ],
  extraDependencies: [
    { name: 'missing-dep', installedVersion: '2.0.0' },
  ],
}

function stagingState({ existingWorkspace, missingWorkspace }) {
  return {
    schema: 'dsh-warm-standby/staging-state@1',
    role: 'standby-target',
    updatedAt: '2026-01-02T00:00:00.000Z',
    source: {
      dshHome: 'C:\\source\\.dsh',
      profile: 'desktop',
      dshVersion: '0.4.1-alpha.1',
    },
    lastBatchId: 'batch-1',
    manifest: {
      ready: true,
      sessions: { count: 2, totalFrames: 5, totalBytes: 1000 },
      attachments: { counts: { verifiedObjects: 1, objectBytes: 500 } },
      workspace: {
        count: 2,
        sha256: 'a'.repeat(64),
        sizeBytes: 100,
        workspaces: [
          { id: 'w1', title: 'Existing workspace', path: existingWorkspace },
          { id: 'w2', title: 'Missing workspace', path: missingWorkspace },
        ],
      },
    },
  }
}

async function setupTarget(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-preflight-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, 'target-dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-desktop-host',
        ],
      },
    },
    dependencies: {},
  }, null, 2))
  const existingWorkspace = path.join(root, 'existing-workspace')
  await mkdir(existingWorkspace, { recursive: true })
  const missingWorkspace = path.join(root, 'missing-workspace')
  const executable = path.join(root, 'DeepSeek Harness.exe')
  await writeFile(executable, 'fixture executable', 'utf8')
  const targetRole = createInitialRoleState('target', new Date('2026-01-01T00:00:00.000Z'))
  const sourceRole = createInitialRoleState('source', new Date('2026-01-01T00:00:00.000Z'))
  return {
    root,
    dshHome,
    executable,
    existingWorkspace,
    missingWorkspace,
    targetRole,
    sourceRole,
    roleStore: { stateDir: root, ensure: async () => targetRole },
    receiver: { readState: async () => stagingState({ existingWorkspace, missingWorkspace }) },
  }
}

test('compares source profile with target profile and reports missing or extra plugins', () => {
  const comparison = compareProfiles(sourceProfile, {
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-desktop-host',
        ],
      },
    },
    dependencies: {},
  })
  assert.equal(comparison.ok, false)
  assert.deepEqual(comparison.missingBundles, ['extra-bundle'])
  assert.deepEqual(comparison.missingDependencies, ['missing-dep'])
  assert.deepEqual(comparison.extraBundles, [])
  assert.deepEqual(comparison.extraDependencies, [])
})

test('target activation preflight reports profile, workspace-path and business-file blockers', async t => {
  const fixture = await setupTarget(t)
  const preflight = await collectTargetPreflight({
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fixture.sourceRole,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: fixture.executable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
    now: new Date('2026-01-02T00:00:00.000Z'),
  })
  assert.equal(preflight.ready, false)
  const codes = new Set(preflight.blockers.map(item => item.code))
  assert.ok(codes.has('target_profile_mismatch'))
  assert.ok(codes.has('target_workspace_mapping_missing'))
  assert.equal(codes.has('target_workspace_path_missing'), false)
  assert.ok(codes.has('workspace_files_not_synced'))
  assert.equal(codes.has('role_state_source_not_active'), false)
  assert.equal(preflight.roleCheck.ok, true)
  assert.equal(preflight.staging.sessions.count, 2)
  assert.equal(preflight.workspacePaths.missingCount, 1)
  assert.equal(preflight.workspacePaths.unresolvedCount, 1)
  assert.equal(preflight.workspacePaths.identityCount, 1)
  assert.equal(preflight.profile.compatibility.missingBundles.includes('extra-bundle'), true)
  assert.equal(preflight.profile.compatibility.missingDependencies.includes('missing-dep'), true)
  assert.equal(preflight.targetDsh.processCount, 0)
  assert.equal(preflight.targetDsh.explorerSessionCount, 1)
  assert.equal(preflight.workspaceFiles.supported, false)
  assert.equal(preflight.pathMapping.supported, true)
  assert.equal(preflight.pathMapping.configExists, false)
  assert.equal(preflight.disk.ok, true)
  assert.equal(preflight.generatedAt, '2026-01-02T00:00:00.000Z')
})

test('target activation preflight blocks a running target DSH and a fenced source', async t => {
  const fixture = await setupTarget(t)
  const fencedSource = {
    ...fixture.sourceRole,
    state: 'fenced',
    owner: 'source',
    activationId: 'activation-1',
  }
  const preflight = await collectTargetPreflight({
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fencedSource,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: path.join(fixture.root, 'missing-dsh.exe'),
    systemProbe: async () => ({
      dshProcessCount: 2,
      explorerSessionCount: 1,
      dshExecutableVersion: null,
    }),
  })
  const codes = new Set(preflight.blockers.map(item => item.code))
  assert.equal(preflight.ready, false)
  assert.ok(codes.has('target_dsh_running'))
  assert.ok(codes.has('target_dsh_executable_missing'))
  assert.ok(codes.has('role_state_source_not_active'))
  assert.ok(codes.has('target_profile_mismatch'))
})

test('staged profile satisfies profile readiness while active profile install remains a warning', async t => {
  const fixture = await setupTarget(t)
  await writeFile(path.join(fixture.root, 'profile-staging-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/profile-staging@1',
    bundleId: 'staged-bundle-1',
    profile: {
      name: 'desktop',
      bundles: sourceProfile.bundles.map(item => ({ ...item })),
      extraDependencies: sourceProfile.extraDependencies.map(item => ({ ...item })),
      excludedBundles: [],
    },
  }, null, 2))
  const preflight = await collectTargetPreflight({
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fixture.sourceRole,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: fixture.executable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
    now: new Date('2026-01-02T00:00:00.000Z'),
  })
  const codes = new Set(preflight.blockers.map(item => item.code))
  assert.equal(codes.has('target_profile_mismatch'), false)
  assert.equal(codes.has('target_profile_staging_mismatch'), false)
  assert.equal(preflight.profile.compatibility.ok, true)
  assert.equal(preflight.profile.stagedProfile.bundleId, 'staged-bundle-1')
  assert.equal(preflight.profile.activeProfileCompatibility.ok, false)
  assert.ok(preflight.warnings.some(item => item.code === 'target_active_profile_pending_install'))
})

test('path mapping configuration resolves unmapped workspaces and reports missing targets', async t => {
  const fixture = await setupTarget(t)
  const mappingStore = new PathMappingStore({ stateDir: path.join(fixture.root, 'receiver-state') })
  await mappingStore.write({
    entries: [
      {
        workspaceId: 'w1',
        title: 'Existing workspace',
        sourcePath: fixture.existingWorkspace,
        targetPath: fixture.existingWorkspace,
      },
      {
        workspaceId: 'w2',
        title: 'Missing workspace',
        sourcePath: fixture.missingWorkspace,
        targetPath: fixture.existingWorkspace,
      },
    ],
  })
  const mapped = await collectTargetPreflight({
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fixture.sourceRole,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: fixture.executable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
    pathMappingStore: mappingStore,
  })
  let codes = new Set(mapped.blockers.map(item => item.code))
  assert.equal(codes.has('target_workspace_mapping_missing'), false)
  assert.equal(codes.has('target_workspace_target_path_missing'), false)
  assert.equal(mapped.pathMapping.configExists, true)
  assert.equal(mapped.pathMapping.summary.mappedCount, 2)
  assert.equal(mapped.workspacePaths.unresolvedCount, 0)
  assert.equal(mapped.workspacePaths.missingTargetCount, 0)

  await mappingStore.write({
    entries: [
      {
        workspaceId: 'w1',
        sourcePath: fixture.existingWorkspace,
        targetPath: fixture.existingWorkspace,
      },
      {
        workspaceId: 'w2',
        sourcePath: fixture.missingWorkspace,
        targetPath: path.join(fixture.root, 'missing-target-dir'),
      },
    ],
  })
  const missingTarget = await collectTargetPreflight({
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fixture.sourceRole,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: fixture.executable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
    pathMappingStore: mappingStore,
  })
  codes = new Set(missingTarget.blockers.map(item => item.code))
  assert.ok(codes.has('target_workspace_target_path_missing'))
  assert.equal(codes.has('target_workspace_mapping_missing'), false)
  assert.equal(missingTarget.workspacePaths.missingTargetCount, 1)
})

test('staged workspace files satisfy the workspace-file preflight only when fingerprints match', async t => {
  const fixture = await setupTarget(t)
  const manifest = {
    schema: 'dsh-warm-standby/workspace-files-manifest@1',
    generatedAt: '2026-01-01T00:00:00.000Z',
    policy: { name: 'warm-standby-default-safe-v1', largeDirBytes: 1024 },
    selectedOptionals: [],
    workspaces: [
      {
        workspaceId: 'w1',
        title: 'Existing workspace',
        files: [{ relativePath: 'README.md', sizeBytes: 3, sha256: 'a'.repeat(64) }],
      },
    ],
    summary: { workspaceCount: 1, fileCount: 1, totalBytes: 3, uniqueObjects: 1 },
  }
  await writeFile(path.join(fixture.root, 'workspace-files-staging-state.json'), JSON.stringify({
    schema: 'dsh-warm-standby/workspace-files-staging@1',
    updatedAt: '2026-01-02T00:00:00.000Z',
    manifest,
    summary: manifest.summary,
  }, null, 2))
  const base = {
    receiver: fixture.receiver,
    roleStore: fixture.roleStore,
    sourceRole: fixture.sourceRole,
    sourceProfile,
    dshHome: fixture.dshHome,
    dshExecutable: fixture.executable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
  }
  const matching = await collectTargetPreflight({
    ...base,
    sourceWorkspaceFiles: {
      fingerprint: workspaceManifestFingerprint(manifest),
      summary: manifest.summary,
      selectedOptionals: [],
    },
  })
  const matchingCodes = new Set(matching.blockers.map(item => item.code))
  assert.equal(matchingCodes.has('workspace_files_not_synced'), false)
  assert.equal(matching.workspaceFiles.supported, true)
  assert.equal(matching.workspaceFiles.synced, true)
  assert.equal(matching.workspaceFiles.fingerprintMatch, true)
  assert.equal(matching.workspaceFiles.staged.fileCount, 1)

  const changed = await collectTargetPreflight({
    ...base,
    sourceWorkspaceFiles: {
      fingerprint: 'b'.repeat(64),
      summary: manifest.summary,
      selectedOptionals: [],
    },
  })
  const changedCodes = new Set(changed.blockers.map(item => item.code))
  assert.ok(changedCodes.has('workspace_files_not_synced'))
  assert.equal(changed.workspaceFiles.synced, false)
  assert.equal(changed.workspaceFiles.fingerprintMatch, false)
})
