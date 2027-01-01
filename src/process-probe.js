import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Read-only local DSH process probe. The application never starts or stops DSH;
 * this is used only to verify that a standby node's DSH is stopped before
 * refreshing its data or promoting it.
 */
export async function probeTargetSystem({ dshExecutable = null } = {}) {
  if (process.platform !== 'win32') {
    return {
      dshProcessCount: null,
      explorerSessionCount: null,
      dshExecutableVersion: null,
      platform: process.platform,
    }
  }
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$exe=$env:DSH_STANDBY_PROBE_EXE",
    "$procs=@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)",
    "$sessions=@(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -ExpandProperty SessionId -Unique)",
    "$ver=$null",
    "if($exe -and (Test-Path -LiteralPath $exe)){$ver=(Get-Item -LiteralPath $exe).VersionInfo.FileVersion}",
    "[pscustomobject]@{dshProcessCount=$procs.Count;explorerSessionCount=$sessions.Count;dshExecutableVersion=$ver} | ConvertTo-Json -Compress",
  ].join('\n')
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env: { ...process.env, DSH_STANDBY_PROBE_EXE: dshExecutable ?? '' },
    windowsHide: true,
    timeout: 10000,
  })
  const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  return {
    dshProcessCount: Number.isInteger(parsed.dshProcessCount) ? parsed.dshProcessCount : null,
    explorerSessionCount: Number.isInteger(parsed.explorerSessionCount) ? parsed.explorerSessionCount : null,
    dshExecutableVersion: typeof parsed.dshExecutableVersion === 'string' ? parsed.dshExecutableVersion : null,
    platform: 'win32',
  }
}
