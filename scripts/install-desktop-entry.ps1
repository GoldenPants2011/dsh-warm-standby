[CmdletBinding()]
param(
  [string]$NodePath = '',
  [string]$Desktop = [Environment]::GetFolderPath('Desktop'),
  [string]$StateDir = '',
  [switch]$StartMenu,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $repo 'src\launcher.js'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
  throw "找不到启动器：$launcher。请在完整项目目录中运行此脚本。"
}

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $command = Get-Command -Name 'node.exe' -ErrorAction SilentlyContinue
  if (-not $command) {
    $command = Get-Command -Name 'node' -ErrorAction SilentlyContinue
  }
  if ($command) { $NodePath = $command.Source }
}
if ([string]::IsNullOrWhiteSpace($NodePath)) {
  throw '找不到 Node.js。请安装 Node.js 22.15 或更新版本，或用 -NodePath 指定 node.exe 的完整路径。'
}
$NodePath = [System.IO.Path]::GetFullPath($NodePath)
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
  throw "找不到 Node.js：$NodePath"
}
$versionText = ((& $NodePath --version) | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $versionText -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
  throw "无法读取 Node.js 版本：$versionText"
}
$nodeVersion = [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
if ($nodeVersion -lt [version]::new(22, 15, 0)) {
  throw "需要 Node.js 22.15 或更新版本；当前是 $versionText。"
}

$arguments = '"' + $launcher + '" --pair'
if (-not [string]::IsNullOrWhiteSpace($StateDir)) {
  $resolvedState = [System.IO.Path]::GetFullPath($StateDir)
  $arguments += ' --state-dir "' + $resolvedState + '"'
}

if ([string]::IsNullOrWhiteSpace($Desktop)) {
  throw '无法确定桌面目录，请用 -Desktop 指定要放置快捷方式的目录。'
}
if (-not (Test-Path -LiteralPath $Desktop -PathType Container)) {
  New-Item -ItemType Directory -Force -Path $Desktop | Out-Null
}

$shell = New-Object -ComObject WScript.Shell
function Save-DshWarmStandbyShortcut {
  param([string]$ShortcutPath, [string]$ShortcutArguments)
  $shortcut = $shell.CreateShortcut($ShortcutPath)
  $shortcut.TargetPath = $NodePath
  $shortcut.Arguments = $ShortcutArguments
  $shortcut.WorkingDirectory = $repo
  $shortcut.Description = 'DSH 独立暖备：未配对时进入配对向导，已有配对时直接启动控制台'
  $shortcut.IconLocation = "$NodePath,0"
  $shortcut.WindowStyle = 1
  $shortcut.Save()
}

$desktopShortcut = Join-Path $Desktop 'DSH 独立暖备.lnk'
if ((Test-Path -LiteralPath $desktopShortcut) -and -not $Force) {
  throw "桌面快捷方式已存在：$desktopShortcut。如需覆盖，请加 -Force。"
}
Save-DshWarmStandbyShortcut -ShortcutPath $desktopShortcut -ShortcutArguments $arguments
Write-Output "已创建桌面快捷方式：$desktopShortcut"

if ($StartMenu) {
  $programs = [Environment]::GetFolderPath('Programs')
  if ([string]::IsNullOrWhiteSpace($programs)) {
    throw '无法确定开始菜单程序目录。'
  }
  New-Item -ItemType Directory -Force -Path $programs | Out-Null
  $startShortcut = Join-Path $programs 'DSH 独立暖备.lnk'
  if ((Test-Path -LiteralPath $startShortcut) -and -not $Force) {
    throw "开始菜单快捷方式已存在：$startShortcut。如需覆盖，请加 -Force。"
  }
  Save-DshWarmStandbyShortcut -ShortcutPath $startShortcut -ShortcutArguments $arguments
  Write-Output "已创建开始菜单快捷方式：$startShortcut"
}

Write-Output "Node.js：$NodePath"
Write-Output "启动器：$launcher"
if (-not [string]::IsNullOrWhiteSpace($StateDir)) {
  Write-Output "状态目录：$resolvedState"
}
Write-Output '双击快捷方式时会自动区分状态：没有配对配置就进入配对向导，已有配对配置就直接启动本机控制台。'
Write-Output '快捷方式不会覆盖已有关系；如需重新配对，请停止两端 DSH，保留旧状态或使用全新的 --state-dir。'
