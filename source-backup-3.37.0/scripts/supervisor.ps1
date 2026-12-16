# 鲸鲸 · 守护进程（服务端 + 微信桥接）
#
# 为什么需要它：
#   桥接的 Python 进程会被微信 UIA 的 COM 拖崩（0xc0000005，Windows 事件日志里能看到），
#   服务端也可能因为关窗口/异常退出。以前两个 bat 都是「启一次就完事」，
#   进程一死，桥接就一直往一个没人监听的 8787 发呆 —— 表现就是「微信桥链接一直断」。
#
# 这个脚本把两件事都管起来：
#   1. 谁退出就 2 秒后拉起来（连续快速崩溃会退避到最长 60 秒，避免刷屏）
#   2. 每 15 秒探一次 http://127.0.0.1:8787/healthz，服务假死也重拉
#   3. 看到 data\PAUSED 就全部停掉并等着（一键终止写的标记）
#
# 用法：双击「启动鲸鲸（全部）.bat」，或
#       powershell -NoProfile -ExecutionPolicy Bypass -File scripts\supervisor.ps1
param(
  [int]$Port = 0,
  [switch]$NoBrowser,
  [switch]$NoBridge,
  [switch]$NoServer
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }
Set-Location $root
$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$logPath = Join-Path $dataDir 'supervisor.log'
$statePath = Join-Path $dataDir 'supervisor-state.json'
$pausedPath = Join-Path $dataDir 'PAUSED'

# 日志轮转：超过 5 MB 就留一份 .1
try {
  if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 5MB)) {
    Move-Item -LiteralPath $logPath -Destination ($logPath + '.1') -Force
  }
} catch { }

function Log($msg) {
  $line = '[' + (Get-Date -Format 'HH:mm:ss') + '] ' + $msg
  Write-Host $line
  try { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 } catch { }
}

# 单实例：两个窗口同时开的时候，第二个直接退出，不再抢 47821 / 8787
$mutex = $null
try {
  $mutex = New-Object System.Threading.Mutex($false, 'Local\whale-girl-supervisor')
  if (-not $mutex.WaitOne(0)) {
    Log '已经有一个守护在跑了，这个窗口不用开（关掉即可）。'
    Write-Host ''
    Write-Host '  要全部停止：双击「一键终止.bat」' -ForegroundColor Yellow
    Start-Sleep -Seconds 3
    exit 0
  }
} catch { }

# 本机代理没开时，残留的 HTTPS_PROXY 会让模型/语音请求连不上；和两个启动 bat 保持一致
foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')) {
  if (Test-Path "env:$name") { Remove-Item "env:$name" -ErrorAction SilentlyContinue }
}
$env:NO_PROXY = '127.0.0.1,localhost,::1'
$env:no_proxy = $env:NO_PROXY
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

$nodeExe = Join-Path $root 'runtime\node.exe'
if (-not (Test-Path $nodeExe)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source }
}
$pyExe = Join-Path $root 'runtime\python\python.exe'
if (-not (Test-Path $pyExe)) {
  $cmd = Get-Command python -ErrorAction SilentlyContinue
  if ($cmd) { $pyExe = $cmd.Source }
}

if (-not $NoServer -and -not $nodeExe) {
  Log '找不到 Node 运行时，服务端起不来（runtime\node.exe 应该在包里）。'
  exit 1
}
if (-not $NoBridge -and -not $pyExe) {
  Log '找不到 Python 运行时，桥接起不来（runtime\python\python.exe 应该在包里）。'
  exit 1
}

$runPort = $Port
if ($runPort -le 0) {
  try {
    $cfg = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.server -and $cfg.server.port) { $runPort = [int]$cfg.server.port }
  } catch { }
  if ($runPort -le 0) { $runPort = 8787 }
}
$healthUrl = "http://127.0.0.1:$runPort/healthz"

$script:serverProc = $null
$script:bridgeProc = $null
$script:serverStartedAt = $null
$script:bridgeStartedAt = $null
$script:serverBackoff = 2
$script:bridgeBackoff = 2
$script:serverStarts = 0
$script:bridgeStarts = 0
$script:healthFails = 0
$script:lastHealthOk = $null
$script:lastHealthCheck = [datetime]::MinValue
$script:externalServer = $false
$script:openBrowserPending = (-not $NoBrowser)

function Format-ExitCode($code) {
  if ($null -eq $code) { return '?' }
  try {
    $n = [int64]$code
    if ($n -lt 0) { $n = $n + 4294967296 }
    if ($n -ge 2147483648) { return ('{0}（0x{1:X8}，多半是原生崩溃）' -f $code, $n) }
    return [string]$code
  } catch { return [string]$code }
}

function Test-PortBusy([int]$p) {
  try {
    return [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
  } catch {
    return $false
  }
}

function Start-Tracked([string]$exe, [string]$argLine, [string]$label) {
  # 用 .NET Process 自己起：Start-Process 加了 -NoNewWindow/重定向后，
  # PowerShell 5.1 就读不到 ExitCode，桥接原生崩溃的 0xC0000005 会变成「?」。
  # CreateNoWindow 的子进程不弹新窗口，输出直接落到守护这个窗口里。
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = $argLine
    $psi.WorkingDirectory = $root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    if (-not $proc.Start()) { throw 'Process.Start() 返回 false' }
    return $proc
  } catch {
    Log ("$label 启动失败：" + $_.Exception.Message)
    return $null
  }
}

function Start-Server {
  $argLine = 'server.js'
  if ($NoBrowser) { $argLine += ' --no-browser' }
  if ($Port -gt 0) { $argLine += " --port=$Port" }
  $p = Start-Tracked $nodeExe $argLine '服务'
  if (-not $p) { return $false }
  $script:serverProc = $p
  $script:serverStartedAt = Get-Date
  $script:serverStarts++
  $script:externalServer = $false
  Log ("服务已启动（pid $($p.Id)，第 $($script:serverStarts) 次）→ " + $healthUrl.Replace('/healthz', ''))
  return $true
}

function Start-Bridge {
  $argLine = '-u "' + (Join-Path $root 'examples\wechatauto_bridge.py') + '"'
  $p = Start-Tracked $pyExe $argLine '微信桥接'
  if (-not $p) { return $false }
  $script:bridgeProc = $p
  $script:bridgeStartedAt = Get-Date
  $script:bridgeStarts++
  Log ("微信桥接已启动（pid $($p.Id)，第 $($script:bridgeStarts) 次）")
  return $true
}

function Stop-Child($proc, $label) {
  if (-not $proc) { return }
  try {
    if (-not $proc.HasExited) {
      Log ("停止 $label（pid $($proc.Id)）")
      & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null
    }
  } catch { }
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri $healthUrl -TimeoutSec 3 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Write-State {
  try {
    $state = [ordered]@{
      updatedAt      = (Get-Date -Format 'o')
      port           = $runPort
      serverPid      = if ($script:serverProc) { $script:serverProc.Id } else { $null }
      bridgePid      = if ($script:bridgeProc) { $script:bridgeProc.Id } else { $null }
      serverStarts   = $script:serverStarts
      bridgeStarts   = $script:bridgeStarts
      healthOk       = $script:lastHealthOk
      healthFails    = $script:healthFails
      externalServer = $script:externalServer
    }
    # 原子写：先写 .tmp 再 rename 覆盖。
    # 2026-12-06 断电后 supervisor-state.json 也变成了「长度不变、内容全 0」，
    # 就是 Set-Content 原地截断造成的；状态文件坏了不致命，但别让它成为第二个坑。
    $tmp = $statePath + '.tmp'
    [System.IO.File]::WriteAllText($tmp, ($state | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $statePath -Force
  } catch { }
}

Log '════════ 鲸鲸守护启动 ════════'
Log ("目录：$root")
Log ("服务：$nodeExe  →  $healthUrl（每 15 秒体检）")
Log ("桥接：$pyExe")
Log '关掉这个窗口 = 服务 + 桥接一起停；用「一键终止.bat」可以连守护一起停。'

if ((Test-Path $dataDir) -and (Test-Path (Join-Path $dataDir 'PAUSED'))) {
  Log '发现 data\PAUSED（上次是一键终止停的），先等一会儿；双击启动 bat 会自动清掉。'
}

$lastStateWrite = [datetime]::MinValue

while ($true) {
  $now = Get-Date

  # ---- 暂停标记：一键终止写的，等用户重新启动 ----
  if (Test-Path $pausedPath) {
    if (($script:serverProc -and -not $script:serverProc.HasExited) -or
        ($script:bridgeProc -and -not $script:bridgeProc.HasExited)) {
      Log '发现 data\PAUSED，把服务和桥接停掉。'
      Stop-Child $script:bridgeProc '微信桥接'
      Stop-Child $script:serverProc '服务'
    }
    $script:serverProc = $null
    $script:bridgeProc = $null
    Start-Sleep -Seconds 3
    continue
  }

  # ---- 服务端 ----
  if (-not $NoServer) {
    if ($script:serverProc -and $script:serverProc.HasExited) {
      $code = $null
      try {
        $script:serverProc.Refresh()
        $code = $script:serverProc.ExitCode
      } catch { $code = '?' }
      $lived = if ($script:serverStartedAt) { [int]((Get-Date) - $script:serverStartedAt).TotalSeconds } else { 0 }
      Log ("服务退出了（code=" + (Format-ExitCode $code) + "，跑了 ${lived}s），${script:serverBackoff}s 后重拉。")
      if ($lived -lt 20) { $script:serverBackoff = [Math]::Min($script:serverBackoff * 2, 60) } else { $script:serverBackoff = 2 }
      $script:serverProc = $null
      Start-Sleep -Seconds $script:serverBackoff
      continue
    }
    if (-not $script:serverProc) {
      if (Test-PortBusy $runPort) {
        if (-not $script:externalServer) {
          Log "端口 $runPort 已经有服务在跑（不是这个守护起的），先接管监控，它没了再拉。"
          $script:externalServer = $true
        }
      } else {
        if (-not (Start-Server)) { Start-Sleep -Seconds 5; continue }
        Start-Sleep -Seconds 2
      }
    }
  }

  # ---- 桥接 ----
  if (-not $NoBridge) {
    if ($script:bridgeProc -and $script:bridgeProc.HasExited) {
      $code = $null
      try {
        $script:bridgeProc.Refresh()
        $code = $script:bridgeProc.ExitCode
      } catch { $code = '?' }
      $lived = if ($script:bridgeStartedAt) { [int]((Get-Date) - $script:bridgeStartedAt).TotalSeconds } else { 0 }
      # 2026-12-10 队长修复（P0）：以前这里只会打「退出了（code=1），Ns 后重拉」，
      # 用户看到 data\supervisor.log 里 17 分钟重拉 10 次也不知道为什么。
      # 现在把桥接自己写的 data\bridge-last-error.json 里的原因（hint）念出来，
      # 并且「微信没登录」这类要人来处理的原因，退避拉到 5 分钟再试，不刷屏。
      $why = ''
      $needHuman = $false
      try {
        $errPath = Join-Path $dataDir 'bridge-last-error.json'
        if (Test-Path $errPath) {
          $errObj = Get-Content $errPath -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($errObj) {
            $why = [string]$errObj.hint
            if (-not $why) { $why = [string]$errObj.message }
            if ($errObj.kind -eq 'WeixinNotRunning' -or $errObj.reason -eq 'weixin-not-running' -or $errObj.reason -eq 'access-denied' -or ($why -and $why -match '微信没登录')) { $needHuman = $true }
          }
        }
      } catch { }
      $line = "微信桥接退出了（code=" + (Format-ExitCode $code) + "，跑了 ${lived}s）"
      if ($why) { $line += "：$why" }
      else { $line += '：没留下原因（看 data\bridge-crash.log）' }
      Log $line
      if ($needHuman) {
        $script:bridgeBackoff = 300
        Log '这个要人动手：先把微信打开并登录，桥接会自己重连（本守护每 5 分钟再试一次，不再刷屏）。'
      } elseif ($lived -lt 20) {
        $script:bridgeBackoff = [Math]::Min($script:bridgeBackoff * 2, 60)
      } else {
        $script:bridgeBackoff = 2
      }
      $script:bridgeProc = $null
      Start-Sleep -Seconds $script:bridgeBackoff
      continue
    }
    if (-not $script:bridgeProc) {
      if (-not (Start-Bridge)) { Start-Sleep -Seconds 5; continue }
      Start-Sleep -Seconds 2
    }
  }

  # ---- 服务端体检：进程在、但 HTTP 不应答 = 假死 ----
  if (-not $NoServer -and ((Get-Date) - $script:lastHealthCheck).TotalSeconds -ge 15) {
    $script:lastHealthCheck = Get-Date
    if (Test-Health) {
      if ($script:healthFails -gt 0) { Log '服务恢复了，健康检查通过。' }
      $script:healthFails = 0
      $script:lastHealthOk = $true
      $script:openBrowserPending = $false
    } else {
      $script:healthFails++
      $script:lastHealthOk = $false
      if ($script:healthFails -ge 3 -and $script:serverProc) {
        Log "服务连续 $($script:healthFails) 次体检不过（进程还在但 HTTP 不应答），重拉。"
        Stop-Child $script:serverProc '服务（假死）'
        $script:serverProc = $null
        $script:healthFails = 0
      }
    }
  }

  # ---- 第一次健康时帮用户开一下网页 ----
  if ($script:openBrowserPending -and $script:lastHealthOk) {
    $script:openBrowserPending = $false
    try { Start-Process ("http://127.0.0.1:$runPort") | Out-Null } catch { }
  }

  if (($now - $lastStateWrite).TotalSeconds -ge 10) {
    $lastStateWrite = $now
    Write-State
  }

  Start-Sleep -Seconds 2
}
