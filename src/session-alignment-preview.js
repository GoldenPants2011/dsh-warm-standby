import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  buildRewriteRoots,
  buildSessionAlignmentPlan,
  rewriteSessionBuffer,
  validateRewrittenSessionBuffer,
} from './session-alignment.js'

export const SESSION_PREVIEW_SCHEMA = 'dsh-warm-standby/session-alignment-preview@1'

const PREVIEW_DIR_NAME = 'activation-preview'
const REPORT_FILE_NAME = 'session-alignment-preview.json'

function nowIso() {
  return new Date().toISOString()
}

function previewError(code, message) {
  return { code, message }
}

function assertInside(root, candidate) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(candidate)
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('preview output path escapes the preview directory')
  }
  return resolved
}

function publicJob(job) {
  return job ? { ...job } : null
}

function summarizeReport(report) {
  return {
    schema: report.schema,
    generatedAt: report.generatedAt,
    jobId: report.jobId,
    dryRun: report.dryRun === true,
    stats: report.stats ?? null,
    skipped: report.skipped ?? null,
    itemCount: Array.isArray(report.items) ? report.items.length : 0,
    warnings: report.warnings ?? [],
  }
}

/**
 * Generate a dry-run preview of session cwd rewrites and storage-group moves.
 * Output is written only under <stateDir>/activation-preview; staged snapshots
 * and active DSH data are never modified.
 */
export function createSessionAlignmentPreviewController({
  receiver,
  stateDir,
  loadMappingView,
  previewRoot = null,
  progress = null,
} = {}) {
  if (!receiver) throw new Error('receiver is required')
  if (!stateDir) throw new Error('stateDir is required')
  if (typeof loadMappingView !== 'function') throw new Error('loadMappingView is required')

  const effectivePreviewRoot = previewRoot
    ? path.resolve(previewRoot)
    : path.join(path.resolve(stateDir), PREVIEW_DIR_NAME)
  const outputDir = path.join(effectivePreviewRoot, 'sessions')
  const reportFile = path.join(effectivePreviewRoot, REPORT_FILE_NAME)

  let job = null
  let running = false
  let runner = null

  async function readLastReport() {
    let text
    try {
      text = await readFile(reportFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
      if (!parsed || parsed.schema !== SESSION_PREVIEW_SCHEMA) return null
      return parsed
    } catch {
      return null
    }
  }

  async function getStatus({ stagingState, mappingView } = {}) {
    let plan = null
    let planError = null
    if (!stagingState) {
      planError = previewError('target_staging_missing', '目标端尚无暂存快照。')
    } else {
      try {
        const built = buildSessionAlignmentPlan({ stagingState, mappingView })
        plan = {
          ok: built.ok,
          summary: built.summary,
          blockers: built.blockers,
          warnings: built.warnings,
        }
      } catch (error) {
        planError = previewError(error.code ?? 'session_alignment_invalid', error.message)
      }
    }
    let lastReport = null
    try {
      const report = await readLastReport()
      lastReport = report ? summarizeReport(report) : null
    } catch {
      lastReport = null
    }
    return { plan, planError, job: publicJob(job), lastReport }
  }

  async function start({ stagingState, mappingView } = {}) {
    if (running) {
      return { started: false, busy: true, job: publicJob(job) }
    }
    if (!stagingState) {
      return {
        started: false,
        blocked: true,
        blockers: [previewError('target_staging_missing', '目标端尚无暂存快照，不能生成会话改写预览。')],
        warnings: [],
        summary: null,
      }
    }
    let plan
    try {
      plan = buildSessionAlignmentPlan({ stagingState, mappingView })
    } catch (error) {
      return {
        started: false,
        blocked: true,
        blockers: [previewError(error.code ?? 'session_alignment_invalid', error.message)],
        warnings: [],
        summary: null,
      }
    }
    if (!plan.ok) {
      return {
        started: false,
        blocked: true,
        blockers: plan.blockers,
        warnings: plan.warnings,
        summary: plan.summary,
      }
    }

    const startedAt = nowIso()
    job = {
      id: `preview-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      state: 'running',
      phase: 'starting',
      message: '正在准备会话改写预览…',
      totalSessions: plan.summary.alignedSessions,
      completedSessions: 0,
      processedFrames: 0,
      processedBytes: 0,
      changedSessions: 0,
      groupMovedSessions: 0,
      rewrittenFields: 0,
      skippedSessions: Math.max(0, plan.items.length - plan.summary.alignedSessions),
      skippedOrphans: plan.summary.excludedOrphans,
      skippedExcludedWorkspaceSessions: plan.summary.excludedWorkspaceSessions,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      error: null,
      blockers: [],
      warnings: plan.warnings,
      summary: plan.summary,
    }
    running = true
    const currentJob = job
    const operation = typeof progress?.start === 'function'
      ? progress.start('session-preview', {
          label: '会话路径改写预览',
          message: job.message,
          phase: 'starting',
          unit: 'sessions',
          total: plan.summary.alignedSessions,
        })
      : null

    runner = (async () => {
      try {
        await executePreview({ job: currentJob, plan, mappingView, operation })
        operation?.complete({
          message: currentJob.message,
          result: {
            id: currentJob.id,
            completedSessions: currentJob.completedSessions,
            changedSessions: currentJob.changedSessions,
            groupMovedSessions: currentJob.groupMovedSessions,
          },
        })
      } catch (error) {
        currentJob.state = 'failed'
        currentJob.phase = 'failed'
        currentJob.error = previewError(error?.code ?? 'session_preview_failed', error?.message ?? String(error))
        currentJob.message = `会话改写预览失败：${currentJob.error.message}`
        currentJob.finishedAt = nowIso()
        currentJob.updatedAt = currentJob.finishedAt
        operation?.fail(error)
        await rm(outputDir, { recursive: true, force: true }).catch(() => {})
        await rm(reportFile, { force: true }).catch(() => {})
      } finally {
        running = false
        runner = null
      }
    })()

    return { started: true, job: publicJob(job) }
  }

  async function executePreview({ job: currentJob, plan, mappingView, operation = null }) {
    const roots = buildRewriteRoots(mappingView)
    const alignedItems = plan.items.filter(item => item.status === 'aligned')
    currentJob.totalSessions = alignedItems.length
    currentJob.skippedSessions = Math.max(0, plan.items.length - alignedItems.length)
    currentJob.skippedOrphans = plan.summary.excludedOrphans
    currentJob.skippedExcludedWorkspaceSessions = plan.summary.excludedWorkspaceSessions

    await rm(outputDir, { recursive: true, force: true })
    await rm(reportFile, { force: true })
    await mkdir(outputDir, { recursive: true })

    currentJob.phase = 'rewriting'
    currentJob.message = '正在读取暂存会话并生成改写预览…'
    currentJob.updatedAt = nowIso()
    operation?.update({
      phase: 'rewriting',
      message: currentJob.message,
      completed: 0,
      total: currentJob.totalSessions,
    })

    const reportItems = []
    for (let index = 0; index < alignedItems.length; index += 1) {
      const item = alignedItems[index]
      if (!item.relativePath || !item.targetRelativePath) {
        throw new Error(`会话 ${item.id} 缺少暂存路径或目标预览路径。`)
      }
      currentJob.message = `正在处理第 ${index + 1}/${alignedItems.length} 个会话`
      currentJob.updatedAt = nowIso()

      const sourceBuffer = await readFile(receiver.stagingPath(item.relativePath))
      const { buffer, stats } = rewriteSessionBuffer(sourceBuffer, roots)
      if (item.needsCwdRewrite && stats.changedFrames === 0) {
        throw new Error(`会话 ${item.id} 的 header cwd 未按路径映射改写。`)
      }
      if (stats.changedFrames > 0) {
        validateRewrittenSessionBuffer(buffer, item.headerId ?? item.id)
      }

      const previewSegments = item.targetRelativePath.split('/')
      if (previewSegments.shift() !== 'sessions' || previewSegments.length === 0) {
        throw new Error(`会话 ${item.id} 的目标预览路径格式无效。`)
      }
      const destination = assertInside(
        outputDir,
        path.join(outputDir, ...previewSegments),
      )
      await mkdir(path.dirname(destination), { recursive: true })
      await writeFile(destination, buffer)

      currentJob.completedSessions += 1
      currentJob.processedFrames += stats.frames
      currentJob.processedBytes += buffer.length
      currentJob.rewrittenFields += stats.rewrittenFields
      if (stats.changedFrames > 0) currentJob.changedSessions += 1
      if (item.needsGroupMove) currentJob.groupMovedSessions += 1
      currentJob.updatedAt = nowIso()
      operation?.update({
        phase: 'rewriting',
        message: `已处理 ${index + 1}/${alignedItems.length} 个会话`,
        completed: currentJob.completedSessions,
        total: currentJob.totalSessions,
      })

      reportItems.push({
        id: item.id,
        targetRelativePath: item.targetRelativePath,
        frames: stats.frames,
        changedFrames: stats.changedFrames,
        rewrittenFields: stats.rewrittenFields,
        cwdRewritten: item.needsCwdRewrite && stats.changedFrames > 0,
        groupMoved: item.needsGroupMove,
        bytes: buffer.length,
      })
    }

    const finishedAt = nowIso()
    const report = {
      schema: SESSION_PREVIEW_SCHEMA,
      generatedAt: finishedAt,
      jobId: currentJob.id,
      dryRun: true,
      wroteStaging: false,
      wroteDshData: false,
      summary: plan.summary,
      warnings: plan.warnings,
      stats: {
        totalSessions: currentJob.totalSessions,
        completedSessions: currentJob.completedSessions,
        changedSessions: currentJob.changedSessions,
        groupMovedSessions: currentJob.groupMovedSessions,
        processedFrames: currentJob.processedFrames,
        processedBytes: currentJob.processedBytes,
        rewrittenFields: currentJob.rewrittenFields,
        skippedSessions: currentJob.skippedSessions,
        skippedOrphans: currentJob.skippedOrphans,
        skippedExcludedWorkspaceSessions: currentJob.skippedExcludedWorkspaceSessions,
      },
      skipped: {
        orphans: plan.summary.excludedOrphans,
        excludedWorkspaceSessions: plan.summary.excludedWorkspaceSessions,
        other: Math.max(
          0,
          currentJob.skippedSessions
            - plan.summary.excludedOrphans
            - plan.summary.excludedWorkspaceSessions,
        ),
      },
      items: reportItems,
    }
    await mkdir(effectivePreviewRoot, { recursive: true })
    await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

    currentJob.phase = 'completed'
    currentJob.state = 'completed'
    currentJob.message = `已生成 ${currentJob.completedSessions} 个会话的改写预览`
    currentJob.finishedAt = finishedAt
    currentJob.updatedAt = finishedAt
  }

  function waitForIdle() {
    return runner ?? Promise.resolve()
  }

  return { start, getStatus, waitForIdle, reportFile, outputDir }
}
