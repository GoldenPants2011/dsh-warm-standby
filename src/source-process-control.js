import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DSH_PROCESS_NAME = 'DeepSeek Harness'

export class SourceStopError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'SourceStopError'
    this.code = code
  }
}

function parseJsonOutput(stdout) {
  const lines = String(stdout ?? '').replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean)
  if (lines.length === 0) throw new Error('empty process probe output')
  return JSON.parse(lines[lines.length - 1])
}

async function defaultStopRunner({ timeoutMs, pollMs }) {
  if (process.platform !== 'win32') {
    throw new SourceStopError('activation_source_stop_unsupported', '当前系统不支持自动停止源端 DSH；请手动停止后再执行激活器。')
  }
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$name='DeepSeek Harness'",
    '$before=@(Get-Process -Name $name -ErrorAction SilentlyContinue)',
    '$prior=$before.Count',
    '$force=0',
    'if($prior -gt 0){',
    '  foreach($proc in $before){ try { $proc.CloseMainWindow() | Out-Null } catch {} }',
    '  Start-Sleep -Milliseconds 1500',
    '  $remaining=@(Get-Process -Name $name -ErrorAction SilentlyContinue)',
    '  foreach($proc in $remaining){ try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop; $force++ } catch {} }',
    '  $deadline=(Get-Date).AddMilliseconds([int]$env:DSH_STANDBY_STOP_TIMEOUT_MS)',
    '  while((Get-Date) -lt $deadline){',
    '    $left=@(Get-Process -Name $name -ErrorAction SilentlyContinue)',
    '    if($left.Count -eq 0){ break }',
    '    Start-Sleep -Milliseconds [int]$env:DSH_STANDBY_STOP_POLL_MS',
    '  }',
    '}',
    '$after=@(Get-Process -Name $name -ErrorAction SilentlyContinue)',
    '[pscustomobject]@{priorProcessCount=$prior;forceStoppedCount=$force;remainingProcessCount=$after.Count} | ConvertTo-Json -Compress',
  ].join('\n')
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env: {
      ...process.env,
      DSH_STANDBY_STOP_TIMEOUT_MS: String(timeoutMs),
      DSH_STANDBY_STOP_POLL_MS: String(pollMs),
    },
    windowsHide: true,
    timeout: timeoutMs + 30000,
    maxBuffer: 256 * 1024,
  })
  return parseJsonOutput(stdout)
}

/**
 * Stop this machine's DeepSeek Harness processes and wait for the process count
 * to reach zero. Call only from a process that is not inside the DSH process
 * tree (see detectDshAncestor).
 */
export async function stopSourceDsh({
  timeoutMs = 60000,
  pollMs = 500,
  runner = defaultStopRunner,
} = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.round(timeoutMs), 10 * 60 * 1000) : 60000
  const poll = Number.isFinite(pollMs) && pollMs > 0 ? Math.min(Math.round(pollMs), 5000) : 500
  let result
  try {
    result = await runner({ timeoutMs: timeout, pollMs: poll })
  } catch (error) {
    if (error instanceof SourceStopError) throw error
    throw new SourceStopError('activation_source_stop_failed', `停止源端 DSH 失败：${error.message}`, { cause: error })
  }
  const priorProcessCount = Number.isInteger(result?.priorProcessCount) ? result.priorProcessCount : null
  const stoppedProcessCount = Number.isInteger(result?.forceStoppedCount) ? result.forceStoppedCount : null
  const remainingProcessCount = Number.isInteger(result?.remainingProcessCount) ? result.remainingProcessCount : null
  if (priorProcessCount === null || remainingProcessCount === null) {
    throw new SourceStopError('activation_source_stop_failed', '源端停源结果不完整，无法确认是否已停止。')
  }
  return { priorProcessCount, stoppedProcessCount, remainingProcessCount }
}

async function defaultAncestorRunner({ pid }) {
  if (process.platform !== 'win32') return { insideDsh: false, known: false }
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    '$byId=@{}',
    'Get-CimInstance Win32_Process | ForEach-Object { $byId[[int]$_.ProcessId]=$_ }',
    '$id=[int]$env:DSH_STANDBY_CLI_PID',
    '$names=New-Object System.Collections.Generic.List[string]',
    'for($i=0;$i -lt 32 -and $id -gt 0;$i++){',
    '  $p=$byId[[int]$id]',
    '  if($null -eq $p){ break }',
    '  if($i -gt 0){ $names.Add([string]$p.Name) }',
    '  $id=[int]$p.ParentProcessId',
    '}',
    "$inside=@($names | Where-Object { $_ -eq 'DeepSeek Harness.exe' }).Count -gt 0",
    "[pscustomobject]@{insideDsh=$inside;ancestorCount=$names.Count} | ConvertTo-Json -Compress",
  ].join('\n')
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env: { ...process.env, DSH_STANDBY_CLI_PID: String(pid) },
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 128 * 1024,
  })
  const parsed = parseJsonOutput(stdout)
  return {
    insideDsh: parsed?.insideDsh === true,
    known: Number.isInteger(parsed?.ancestorCount) && parsed.ancestorCount > 0,
  }
}

/**
 * Detect whether this process was started under the source DSH process tree.
 * If so, auto-stop would terminate the activator itself and must be refused.
 */
export async function detectDshAncestor({ pid = process.pid, runner = defaultAncestorRunner } = {}) {
  try {
    const result = await runner({ pid })
    if (result?.known === false) return { insideDsh: false, known: false }
    return { insideDsh: result?.insideDsh === true, known: result?.known !== false }
  } catch (error) {
    return { insideDsh: false, known: false, error: error.message }
  }
}

export { DSH_PROCESS_NAME }
