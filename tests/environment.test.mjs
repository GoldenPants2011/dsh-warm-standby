import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { detectEnvironment } from '../src/environment.js'

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
}

async function writeText(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, value, 'utf8')
}

async function createFixture(t) {
  const homeDir = await temporaryDirectory(t)
  const dshHome = path.join(homeDir, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  const modules = path.join(profileDir, 'node_modules')

  await writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/base', 'dsh-lan-migration', 'extra-bundle'],
      },
    },
    dependencies: {
      'dsh-lan-migration': 'link:D:/demo/plugin',
      'extra-bundle': '^1.2.3',
      'extra-dep': '2.0.0',
    },
  })
  // @deepseek-ai/base intentionally has no installed package in this fixture;
  // DSH bundles supplied internally do not need a profile-local version.
  await writeJson(path.join(modules, 'dsh-lan-migration', 'package.json'), {
    name: 'dsh-lan-migration',
    version: '0.16.22',
  })
  await writeJson(path.join(modules, 'extra-bundle', 'package.json'), {
    name: 'extra-bundle',
    version: '1.2.3',
  })
  await writeJson(path.join(modules, 'extra-dep', 'package.json'), {
    name: 'extra-dep',
    version: '2.0.0',
  })

  await writeJson(path.join(dshHome, 'storages', 'workspace.json'), {
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'workspace-a',
      workspaceIds: ['workspace-a', 'workspace-b'],
      archivedSessionIds: ['s2'],
      pinnedSessionIds: ['s1'],
    },
    tables: {
      workspaces: {
        'workspace-a': {
          title: '演示工作区A',
          defaultEnvironmentId: 'env-a',
          sessionIds: ['s1'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        'workspace-b': {
          title: '演示工作区B',
          defaultEnvironmentId: 'env-b',
          sessionIds: ['s2', 'missing-session'],
          createdAt: '2026-01-03T00:00:00.000Z',
          updatedAt: '2026-01-04T00:00:00.000Z',
        },
      },
      environments: {
        'env-a': { resources: [{ kind: 'dir', path: 'X:\\demo-a' }] },
        'env-b': { resources: [{ kind: 'dir', path: 'X:\\demo-b' }] },
      },
    },
  })

  const sessionOne = path.join(dshHome, 'sessions', 'group-a', 'session-s1', 'session.v4.jsonl.zstd')
  const sessionTwo = path.join(dshHome, 'sessions', 'group-b', 'session-s2', 'session.v4.jsonl.zstd')
  await writeText(sessionOne, '0123456789')
  await writeText(sessionTwo, 'abcdefghijklmnopqrst')
  await utimes(sessionOne, new Date('2026-01-05T00:00:00.000Z'), new Date('2026-01-05T00:00:00.000Z'))
  await utimes(sessionTwo, new Date('2026-02-05T00:00:00.000Z'), new Date('2026-02-05T00:00:00.000Z'))

  return { homeDir, dshHome, profileDir }
}

test('detects DSH directory, profile plugins, workspaces and session metadata', async t => {
  const fixture = await createFixture(t)
  const executable = path.join(fixture.homeDir, 'fake-app', 'DSH.exe')
  const environment = await detectEnvironment({
    homeDir: fixture.homeDir,
    dshHome: fixture.dshHome,
    env: {
      DSH_VERSION: '0.4.1-alpha.1',
      DSH_NODE_EXECUTABLE: executable,
    },
    discoverExecutable: false,
  })

  assert.equal(environment.mode, 'read-only')
  assert.equal(environment.app.id, 'dsh-warm-standby')
  assert.equal(environment.app.phaseLabel, '预览版')
  assert.equal(environment.dsh.home, fixture.dshHome)
  assert.equal(environment.dsh.homeExists, true)
  assert.equal(environment.dsh.homeReadable, true)
  assert.equal(environment.dsh.profile, 'desktop')
  assert.equal(environment.dsh.profileDir, fixture.profileDir)
  assert.equal(environment.dsh.profileExists, true)
  assert.equal(environment.dsh.version, '0.4.1-alpha.1')
  assert.equal(environment.dsh.versionSource, 'env')
  assert.equal(environment.dsh.executable, executable)
  assert.equal(environment.dsh.appDir, path.dirname(executable))
  assert.equal(environment.dsh.executableExists, false)
  assert.deepEqual(environment.warnings, [])

  assert.equal(environment.plugins.bundleCount, 3)
  assert.equal(environment.plugins.extraDependencyCount, 1)
  assert.equal(environment.plugins.installedCount, 3)

  const base = environment.plugins.items.find(item => item.name === '@deepseek-ai/base')
  assert.equal(base.source, 'builtin')
  assert.equal(base.installedVersion, null)
  assert.equal(base.enabledBundle, true)
  const lanMigration = environment.plugins.items.find(item => item.name === 'dsh-lan-migration')
  assert.equal(lanMigration.source, 'local')
  assert.equal(lanMigration.installedVersion, '0.16.22')
  assert.equal(lanMigration.spec, 'link:D:/demo/plugin')
  const extra = environment.plugins.items.find(item => item.name === 'extra-dep')
  assert.equal(extra.enabledBundle, false)
  assert.equal(extra.role, 'dependency')
  assert.equal(extra.installedVersion, '2.0.0')

  assert.equal(environment.workspaces.count, 2)
  assert.equal(environment.workspaces.defaultWorkspaceId, 'workspace-a')
  const workspaceA = environment.workspaces.items.find(item => item.id === 'workspace-a')
  const workspaceB = environment.workspaces.items.find(item => item.id === 'workspace-b')
  assert.equal(workspaceA.title, '演示工作区A')
  assert.equal(workspaceA.path, 'X:\\demo-a')
  assert.equal(workspaceA.isDefault, true)
  assert.deepEqual(workspaceA.sessionIds, ['s1'])
  assert.deepEqual(workspaceB.sessionIds, ['s2', 'missing-session'])
  assert.equal(workspaceB.isDefault, false)

  assert.equal(environment.sessions.count, 2)
  assert.equal(environment.sessions.groupCount, 2)
  assert.equal(environment.sessions.totalBytes, 30)
  assert.equal(environment.sessions.items[0].id, 'session-s2')
  assert.equal(environment.sessions.items[0].sessionFile, 'session.v4.jsonl.zstd')
  assert.equal(environment.sessions.items[0].sizeBytes, 20)
  assert.equal(environment.sessions.items[0].archived, true)
  assert.equal(environment.sessions.items[0].pinned, false)
  assert.deepEqual(environment.sessions.items[0].workspaceTitles, ['演示工作区B'])
  assert.equal(environment.sessions.items[1].id, 'session-s1')
  assert.equal(environment.sessions.items[1].archived, false)
  assert.equal(environment.sessions.items[1].pinned, true)
  assert.deepEqual(environment.sessions.items[1].workspaceTitles, ['演示工作区A'])
})

test('bounds the returned session metadata list without changing totals', async t => {
  const fixture = await createFixture(t)
  const environment = await detectEnvironment({
    homeDir: fixture.homeDir,
    dshHome: fixture.dshHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
    maxSessions: 1,
  })
  assert.equal(environment.sessions.count, 2)
  assert.equal(environment.sessions.items.length, 1)
  assert.equal(environment.sessions.truncated, true)
  assert.equal(environment.sessions.totalBytes, 30)
})

test('reports a missing DSH home as warnings instead of failing the route', async t => {
  const homeDir = await temporaryDirectory(t)
  const missingHome = path.join(homeDir, 'missing-dsh')
  const environment = await detectEnvironment({
    homeDir,
    dshHome: missingHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  })
  assert.equal(environment.dsh.homeExists, false)
  assert.equal(environment.dsh.homeReadable, false)
  assert.equal(environment.dsh.profileExists, false)
  assert.equal(environment.plugins.bundleCount, 0)
  assert.equal(environment.workspaces.count, 0)
  assert.equal(environment.sessions.count, 0)
  assert.ok(environment.warnings.some(warning => warning.code === 'dsh_home_missing'))
  assert.ok(environment.warnings.some(warning => warning.code === 'profile_missing'))
  assert.ok(environment.warnings.some(warning => warning.code === 'workspace_registry_missing'))
  assert.ok(environment.warnings.some(warning => warning.code === 'sessions_missing'))
})

test('keeps other metadata readable when workspace.json is malformed', async t => {
  const fixture = await createFixture(t)
  await writeText(path.join(fixture.dshHome, 'storages', 'workspace.json'), '{broken')
  const environment = await detectEnvironment({
    homeDir: fixture.homeDir,
    dshHome: fixture.dshHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  })
  assert.equal(environment.workspaces.count, 0)
  assert.equal(environment.sessions.count, 2)
  assert.equal(environment.plugins.bundleCount, 3)
  assert.ok(environment.warnings.some(warning => warning.code === 'workspace_registry_invalid'))
})
