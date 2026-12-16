# 鲸鲸 · 一键终止所有
# 停掉：服务（8787）、微信桥接、桥接守护循环、启动器窗口、快捷键守护，并写 data\PAUSED 防止被自动拉起
# 用法：双击 一键终止.bat，或 powershell -File scripts\stop-all.ps1
param(
  [switch]$KeepHotkey,
  [switch]$Quiet
)

$ErrorActionPreference = 'Continue'

$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }
Set-Location $root
$dataDir = Join-Path $root 'data'

function Say($msg, $color = 'Gray') {
  if (-not $Quiet) { Write-Host $msg -ForegroundColor $color }
}

Say ''
Say '  ==========================================' 'Cyan'
Say '    正在终止鲸鲸的所有进程' 'Cyan'
Say '  ==========================================' 'Cyan'
Say ''

# 1) 先立暂停标记：bridge_loop.bat 看到它就乖乖等着，不会 3 秒后把桥接拉起来
try {
  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $dataDir 'PAUSED') -Value ([string](Get-Date -Format 'o')) -Encoding UTF8
  Say '  · 已写入 data\PAUSED（防止自动重启）'
} catch {
  Say ('  ! 写 PAUSED 失败：' + $_.Exception.Message) 'Yellow'
}

$patterns = @(
  @{ Match = 'supervisor.ps1';       Label = '鲸鲸守护' },
  @{ Match = 'wechatauto_bridge.py'; Label = '微信桥接' },
  @{ Match = 'bridge_loop.bat';      Label = '桥接守护循环' },
  @{ Match = '启动微信桥接.bat';      Label = '桥接启动窗口' },
  @{ Match = '启动鲸鱼娘.bat';        Label = '服务启动窗口' },
  @{ Match = '启动鲸鲸';              Label = '守护启动窗口' },
  @{ Match = 'server.js';            Label = '鲸鲸服务' }
)
if (-not $KeepHotkey) {
  $patterns += @{ Match = 'hotkey_daemon.py'; Label = '快捷键守护' }
}

# 自己 + 所有祖先进程永不杀：命令行里出现项目路径的情况太常见了，
# 以前只排除 $PID，结果会把自己所在的终端/编辑器一起带走。
$protectedPids = New-Object System.Collections.Generic.HashSet[int]
function Add-SelfAndAncestors {
  $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $map = @{}
  foreach ($p in $all) { $map[[int]$p.ProcessId] = $p }
  $cur = $PID
  $guard = 0
  while ($cur -and $map.ContainsKey([int]$cur) -and $guard -lt 32) {
    [void]$protectedPids.Add([int]$cur)
    $cur = [int]$map[[int]$cur].ParentProcessId
    $guard++
  }
}
Add-SelfAndAncestors

function Find-Targets {
  $found = @()
  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $allowed = @('node.exe', 'python.exe', 'pythonw.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe', 'DSH Desktop.exe')
  foreach ($p in $patterns) {
    foreach ($proc in $procs) {
      if (-not $proc.CommandLine) { continue }
      if ($protectedPids.Contains([int]$proc.ProcessId)) { continue }
      if ($allowed -notcontains $proc.Name) { continue }
      if ($proc.CommandLine -notlike ('*' + $p.Match + '*')) { continue }
      # 必须真的引用本项目的目录，避免误伤「命令行里刚好提到 whale-girl」的编辑器/终端
      if ($proc.CommandLine -notlike ('*' + $root + '*')) { continue }
      # 别碰 DeepSeek Harness 自己的子进程，只杀真正跑 server.js 的那个
      if ($proc.Name -eq 'DSH Desktop.exe' -and $p.Match -ne 'server.js') { continue }
      $found += [pscustomobject]@{ Pid = $proc.ProcessId; Label = $p.Label }
    }
  }
  return $found
}

# 2) 多轮清扫：杀父进程的时候可能正好有子进程在启动，多扫两遍才干净
$killed = New-Object System.Collections.ArrayList
for ($pass = 1; $pass -le 3; $pass++) {
  $targets = @(Find-Targets | Sort-Object Pid -Unique)
  if ($targets.Count -eq 0) { break }
  foreach ($t in $targets) {
    if ($t.Pid -eq $PID) { continue }
    $null = & taskkill.exe /PID $t.Pid /T /F 2>&1
    if ($LASTEXITCODE -eq 0) {
      [void]$killed.Add(('{0} pid {1}' -f $t.Label, $t.Pid))
      Say ('  · 已停止 ' + $t.Label + ' pid ' + $t.Pid)
    }
  }
  Start-Sleep -Milliseconds 700
}

# 3) 兜底：还在监听 8787 的，按端口再杀一次
Start-Sleep -Milliseconds 300
$listener = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique
foreach ($procId in @($listener)) {
  if (-not $procId -or $procId -eq $PID) { continue }
  $null = & taskkill.exe /PID $procId /T /F 2>&1
  if ($LASTEXITCODE -eq 0) {
    [void]$killed.Add(('8787 端口 pid {0}' -f $procId))
    Say ('  · 已停止占用 8787 的进程 pid ' + $procId)
  }
}

# 4) 确认结果
Start-Sleep -Milliseconds 700
$left = @(Find-Targets | Sort-Object Pid -Unique)
$portLeft = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue).Count

Say ''
if ($left.Count -eq 0 -and $portLeft -eq 0) {
  if ($killed.Count -eq 0) {
    Say '  没有在跑的东西，已经是停着的状态。' 'Green'
  } else {
    Say ('  已全部终止，共 ' + $killed.Count + ' 个进程。') 'Green'
  }
} else {
  Say '  还有没停干净的：' 'Yellow'
  foreach ($x in $left) { Say ('    - ' + $x.Label + ' pid ' + $x.Pid) 'Yellow' }
  if ($portLeft -gt 0) { Say '    - 8787 端口还在监听' 'Yellow' }
  Say '  再运行一次这个脚本，或者用任务管理器结束。' 'Yellow'
}
Say ''
Say '  恢复方法：双击「启动鲸鱼娘.bat」，再双击「启动微信桥接.bat」'
Say '  （桥接启动时会自动清掉 data\PAUSED）'
Say ''
