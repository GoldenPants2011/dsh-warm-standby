import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { normalizePairingDisplayName } from './pairing-protocol.js'

const execFileAsync = promisify(execFile)

export function defaultDisplayName(hostname = os.hostname()) {
  try {
    return normalizePairingDisplayName(hostname || 'DSH 暖备终端')
  } catch {
    return 'DSH 暖备终端'
  }
}

function absoluteEnvironmentPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  return path.resolve(value.trim())
}

/**
 * When DSH is stopped, its running-process path is unavailable. Look for its
 * Start Menu/Desktop shortcut (the normal Windows way users launch it) and for
 * common install locations. Only a local executable path is returned.
 */
export async function discoverWindowsDshExecutable() {
  if (process.platform !== 'win32') return null
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$candidates = New-Object System.Collections.Generic.List[string]',
    "$process = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1",
    'if ($process -and $process.Path) { $candidates.Add($process.Path) }',
    '$common = @(',
    '  (Join-Path $env:LOCALAPPDATA "Programs\\DeepSeek Harness\\DeepSeek Harness.exe"),',
    '  (Join-Path $env:ProgramFiles "DeepSeek Harness\\DeepSeek Harness.exe"),',
    '  (Join-Path ${env:ProgramFiles(x86)} "DeepSeek Harness\\DeepSeek Harness.exe"),',
    '  (Join-Path $env:ProgramFiles "deepseek\\DeepSeek Harness.exe"),',
    '  (Join-Path ${env:ProgramFiles(x86)} "deepseek\\DeepSeek Harness.exe")',
    ')',
    'foreach ($candidate in $common) { if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { $candidates.Add($candidate) } }',
    '$shell = New-Object -ComObject WScript.Shell',
    "$dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms'))",
    'foreach ($dir in $dirs) {',
    "  if (-not (Test-Path -LiteralPath $dir)) { continue }",
    "  Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {",
    '    try {',
    '      $target = $shell.CreateShortcut($_.FullName).TargetPath',
    "      if ($target -and (Test-Path -LiteralPath $target -PathType Leaf) -and ((Split-Path -Leaf $target) -match 'DeepSeek.*Harness.*\\.exe$')) {",
    '        $candidates.Add($target)',
    '      }',
    '    } catch {}',
    '  }',
    '}',
    '$candidates | Where-Object { $_ } | Select-Object -Unique -First 8 | ConvertTo-Json -Compress',
  ].join('\n')
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 },
    )
    const trimmed = stdout.trim()
    if (!trimmed) return null
    let candidates
    try {
      candidates = JSON.parse(trimmed)
    } catch {
      return null
    }
    const list = Array.isArray(candidates) ? candidates : [candidates]
    for (const candidate of list) {
      if (typeof candidate === 'string' && path.isAbsolute(candidate)) return path.resolve(candidate)
    }
  } catch {
    return null
  }
  return null
}

export async function detectOnboardingDefaults({
  env = process.env,
  homeDir = os.homedir(),
  hostname = os.hostname(),
  detectExecutable = true,
  discoverExecutable = discoverWindowsDshExecutable,
} = {}) {
  const dshHome = path.resolve(env.DSH_HOME || path.join(homeDir, '.dsh'))
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim()
    ? env.DSH_PROFILE.trim()
    : 'desktop'
  const envExecutable = absoluteEnvironmentPath(
    env.DSH_STANDBY_TARGET_DSH_EXECUTABLE || env.DSH_NODE_EXECUTABLE || env.DSH_EXECUTABLE,
  )
  let dshExecutable = envExecutable
  let executableDetected = Boolean(envExecutable)
  if (!dshExecutable && detectExecutable && typeof discoverExecutable === 'function') {
    try {
      const found = await discoverExecutable()
      if (typeof found === 'string' && found && path.isAbsolute(found)) {
        dshExecutable = path.resolve(found)
        executableDetected = true
      }
    } catch {
      dshExecutable = null
    }
  }
  return {
    displayName: defaultDisplayName(hostname),
    dshHome,
    profile,
    dshExecutable,
    executableDetected,
  }
}
