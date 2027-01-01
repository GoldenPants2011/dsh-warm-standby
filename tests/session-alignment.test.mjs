import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import test from 'node:test'
import {
  buildSessionAlignmentPlan,
  encodeWorkspaceGroup,
  rewriteSessionBuffer,
} from '../src/session-alignment.js'
import { decodeZstdFrame, scanZstdFrames } from '../src/zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frameLines(lines) {
  return zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

test('encodes workspace paths into DSH session group names', () => {
  assert.equal(
    encodeWorkspaceGroup('C:\\work\\project'),
    '--C-work-project--',
  )
  assert.equal(encodeWorkspaceGroup('F:\\示例工作区'), '--F-~793A~4F8B~5DE5~4F5C~533A--')
  assert.equal(encodeWorkspaceGroup('G:\\测试目录2'), '--G-~6D4B~8BD5~76EE~5F552--')
  assert.equal(encodeWorkspaceGroup('F:\\standby-demo'), '--F-standby-demo--')
})

function sampleState() {
  return {
    manifest: {
      workspace: {
        workspaces: [
          { id: 'w1', title: 'Workspace one', path: 'C:\\source\\w1' },
          { id: 'w2', title: 'Workspace two', path: 'C:\\source\\w2' },
        ],
      },
      sessions: {
        items: [
          {
            id: 's1',
            group: encodeWorkspaceGroup('C:\\source\\w1'),
            header: { cwd: 'C:\\source\\w1\\sub' },
            workspaceTitles: ['Workspace one'],
          },
          {
            id: 's2',
            group: encodeWorkspaceGroup('C:\\source\\w2'),
            header: { cwd: 'C:\\source\\w2' },
            workspaceTitles: ['Workspace two'],
          },
          {
            id: 's3',
            group: encodeWorkspaceGroup('D:\\orphan'),
            header: { cwd: 'D:\\orphan' },
            workspaceTitles: [],
          },
          {
            id: 's4',
            group: encodeWorkspaceGroup('D:\\attached-orphan'),
            header: { cwd: 'D:\\attached-orphan' },
            workspaceTitles: ['Workspace one'],
          },
          { id: 's5', group: encodeWorkspaceGroup('C:\\source\\w1'), header: {}, workspaceTitles: [] },
        ],
      },
    },
  }
}

test('builds a session cwd and group alignment plan with blockers and orphan warnings', () => {
  const plan = buildSessionAlignmentPlan({
    stagingState: sampleState(),
    mappingView: {
      workspaces: [
        {
          workspaceId: 'w1',
          sourcePath: 'C:\\source\\w1',
          targetPath: 'D:\\target\\w1',
          mode: 'mapped',
        },
        {
          workspaceId: 'w2',
          sourcePath: 'C:\\source\\w2',
          targetPath: 'C:\\source\\w2',
          mode: 'identity',
        },
      ],
    },
  })
  assert.equal(plan.summary.totalSessions, 5)
  assert.equal(plan.summary.alignedSessions, 2)
  assert.equal(plan.summary.unmappedAttached, 1)
  assert.equal(plan.summary.orphanSessions, 1)
  assert.equal(plan.summary.missingCwd, 1)
  assert.equal(plan.summary.cwdRewrites, 1)
  assert.equal(plan.summary.groupMoves, 1)
  assert.equal(plan.summary.pendingSessionChanges, 2)
  assert.equal(plan.summary.excludedOrphans, 1)
  assert.equal(plan.summary.excludedWorkspaceSessions, 0)
  assert.equal(plan.items.find(item => item.id === 's3').status, 'excluded_orphan')
  const codes = new Set(plan.blockers.map(item => item.code))
  assert.ok(codes.has('target_session_cwd_unmapped'))
  assert.ok(codes.has('target_session_cwd_missing'))
  assert.ok(plan.warnings.some(item => item.code === 'target_session_orphan_excluded'))
  assert.equal(plan.ok, false)
})

test('excludes unlinked orphan sessions without blocking, but blocks linked exclusions', () => {
  const orphanOnly = buildSessionAlignmentPlan({
    stagingState: {
      manifest: {
        workspace: { workspaces: [{ id: 'w1', title: 'One', path: 'C:\\source\\w1' }] },
        sessions: {
          items: [
            {
              id: 's1',
              group: encodeWorkspaceGroup('C:\\source\\w1'),
              header: { id: 's1', cwd: 'C:\\source\\w1' },
              workspaceTitles: ['One'],
            },
            {
              id: 's2',
              group: encodeWorkspaceGroup('D:\\orphan'),
              header: { id: 's2', cwd: 'D:\\orphan' },
              workspaceTitles: [],
            },
          ],
        },
      },
    },
    mappingView: {
      workspaces: [{ workspaceId: 'w1', sourcePath: 'C:\\source\\w1', targetPath: 'D:\\target\\w1', mode: 'mapped' }],
    },
  })
  assert.equal(orphanOnly.ok, true)
  assert.equal(orphanOnly.summary.alignedSessions, 1)
  assert.equal(orphanOnly.summary.orphanSessions, 1)
  assert.equal(orphanOnly.summary.excludedOrphans, 1)
  assert.deepEqual(orphanOnly.blockers.map(item => item.code), [])
  assert.ok(orphanOnly.warnings.some(item => item.code === 'target_session_orphan_excluded'))

  const linked = buildSessionAlignmentPlan({
    stagingState: {
      manifest: {
        workspace: { workspaces: [{ id: 'w1', title: 'One', path: 'C:\\source\\w1' }] },
        sessions: {
          items: [
            {
              id: 's1',
              group: encodeWorkspaceGroup('C:\\source\\w1'),
              header: { id: 's1', cwd: 'C:\\source\\w1' },
              workspaceTitles: ['One'],
            },
            {
              id: 's2',
              group: encodeWorkspaceGroup('D:\\orphan'),
              header: { id: 's2', cwd: 'D:\\orphan', parentSession: 's1' },
              workspaceTitles: [],
            },
          ],
        },
      },
    },
    mappingView: {
      workspaces: [{ workspaceId: 'w1', sourcePath: 'C:\\source\\w1', targetPath: 'D:\\target\\w1', mode: 'mapped' }],
    },
  })
  assert.equal(linked.ok, false)
  assert.equal(linked.summary.excludedOrphans, 0)
  assert.equal(linked.summary.linkedExcludedSessions, 1)
  assert.equal(linked.items.find(item => item.id === 's2').status, 'excluded_linked')
  assert.ok(linked.blockers.some(item => item.code === 'target_session_excluded_linked'))
  assert.ok(!linked.warnings.some(item => item.code === 'target_session_orphan_excluded'))
})

test('excluded workspaces remove their sessions from alignment without blocking', () => {
  const plan = buildSessionAlignmentPlan({
    stagingState: {
      manifest: {
        workspace: {
          workspaces: [
            { id: 'w1', title: 'One', path: 'C:\\source\\w1' },
            { id: 'w2', title: 'Two', path: 'C:\\source\\w2' },
          ],
        },
        sessions: {
          items: [
            {
              id: 's1',
              group: encodeWorkspaceGroup('C:\\source\\w1'),
              header: { id: 's1', cwd: 'C:\\source\\w1' },
              workspaceTitles: ['One'],
            },
            {
              id: 's2',
              group: encodeWorkspaceGroup('C:\\source\\w2'),
              header: { id: 's2', cwd: 'C:\\source\\w2' },
              workspaceTitles: ['Two'],
            },
          ],
        },
      },
    },
    mappingView: {
      workspaces: [
        { workspaceId: 'w1', sourcePath: 'C:\\source\\w1', targetPath: 'D:\\target\\w1', mode: 'mapped' },
        { workspaceId: 'w2', sourcePath: 'C:\\source\\w2', targetPath: null, mode: 'excluded' },
      ],
    },
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.summary.alignedSessions, 1)
  assert.equal(plan.summary.excludedWorkspaceSessions, 1)
  assert.equal(plan.summary.excludedWorkspaces, 1)
  assert.equal(plan.items.find(item => item.id === 's2').status, 'excluded_workspace')
  assert.ok(plan.warnings.some(item => item.code === 'target_session_workspace_excluded'))
})

test('rejects duplicate target workspaces and reports incomplete mappings', () => {
  const duplicate = buildSessionAlignmentPlan({
    stagingState: {
      manifest: {
        workspace: {
          workspaces: [
            { id: 'w1', title: 'One', path: 'C:\\source\\w1' },
            { id: 'w2', title: 'Two', path: 'C:\\source\\w2' },
          ],
        },
        sessions: { items: [] },
      },
    },
    mappingView: {
      workspaces: [
        { workspaceId: 'w1', sourcePath: 'C:\\source\\w1', targetPath: 'D:\\target\\same', mode: 'mapped' },
        { workspaceId: 'w2', sourcePath: 'C:\\source\\w2', targetPath: 'D:\\target\\same', mode: 'mapped' },
      ],
    },
  })
  assert.ok(duplicate.blockers.some(item => item.code === 'target_workspace_mapping_duplicate_target'))

  const incomplete = buildSessionAlignmentPlan({
    stagingState: {
      manifest: {
        workspace: { workspaces: [{ id: 'w1', title: 'One', path: 'C:\\source\\w1' }] },
        sessions: {
          items: [{
            id: 's1',
            group: encodeWorkspaceGroup('C:\\source\\w1'),
            header: { cwd: 'C:\\source\\w1' },
            workspaceTitles: ['One'],
          }],
        },
      },
    },
    mappingView: {
      workspaces: [
        { workspaceId: 'w1', sourcePath: 'C:\\source\\w1', targetPath: null, mode: 'unmapped' },
      ],
    },
  })
  assert.equal(incomplete.summary.mappingIncomplete, 1)
  assert.equal(incomplete.summary.alignedSessions, 0)
  assert.ok(incomplete.blockers.some(item => item.code === 'target_session_mapping_incomplete'))
})

test('rewrites cwd and nested path fields while preserving unrelated frames and text', () => {
  const header = {
    type: 'session',
    version: 4,
    id: 's1',
    cwd: 'C:\\source\\w1',
  }
  const events = [
    { type: 'a', data: { cwd: 'C:\\source\\w1\\sub' } },
    { type: 'b', data: { path: 'C:\\source\\w1\\dir\\file.txt', nested: { path: 'C:\\source\\w1\\inner' } } },
    { type: 'c', data: { cwd: 'C:\\source\\other', text: 'C:\\source\\w1\\history' } },
  ]
  const input = Buffer.concat([
    frameLines([JSON.stringify(header)]),
    frameLines(events.map(item => JSON.stringify(item))),
    frameLines([JSON.stringify({ type: 'd', data: { value: 1 } })]),
    frameLines([JSON.stringify({
      type: 'deliverables/presented',
      data: {
        files: [
          { path: 'C:\\source\\w1\\docs\\review\\index.html', description: 'review' },
          { path: 'C:\\source\\other\\outside.html', description: 'outside' },
        ],
      },
    })]),
  ])
  const originalCopy = Buffer.from(input)
  const result = rewriteSessionBuffer(input, [
    { sourcePath: 'C:\\source\\w1', targetPath: 'D:\\target\\w1' },
  ])
  assert.deepEqual(input, originalCopy)
  assert.equal(result.stats.frames, 4)
  assert.equal(result.stats.changedFrames, 3)
  assert.equal(result.stats.rewrittenFields, 5)
  const scan = scanZstdFrames(result.buffer)
  assert.equal(scan.tornStart, undefined)
  assert.equal(scan.frames.length, 4)
  const plaintexts = scan.frames.map(frame =>
    decodeZstdFrame(result.buffer.subarray(frame.start, frame.end)).toString('utf8'))
  assert.equal(plaintexts[0].split('\n').filter(Boolean).length, 1)
  const rewrittenHeader = JSON.parse(plaintexts[0].trim())
  assert.equal(rewrittenHeader.cwd, 'D:\\target\\w1')
  assert.equal(rewrittenHeader.id, 's1')
  const rewrittenEvents = plaintexts[1].split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(rewrittenEvents[0].data.cwd, 'D:\\target\\w1\\sub')
  assert.equal(rewrittenEvents[1].data.path, 'D:\\target\\w1\\dir\\file.txt')
  assert.equal(rewrittenEvents[1].data.nested.path, 'D:\\target\\w1\\inner')
  assert.equal(rewrittenEvents[2].data.cwd, 'C:\\source\\other')
  assert.equal(rewrittenEvents[2].data.text, 'C:\\source\\w1\\history')
  assert.deepEqual(JSON.parse(plaintexts[2].trim()), { type: 'd', data: { value: 1 } })
  const deliverables = JSON.parse(plaintexts[3].trim())
  assert.equal(deliverables.data.files[0].path, 'D:\\target\\w1\\docs\\review\\index.html')
  assert.equal(deliverables.data.files[0].description, 'review')
  assert.equal(deliverables.data.files[1].path, 'C:\\source\\other\\outside.html')
})
