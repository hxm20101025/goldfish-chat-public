<#
上传副本清除密钥：扫描一个目录里的真实 API Key / 凭据。

默认只报告，不改任何文件；加 -Apply 才把命中值换成占位符。
和 build-release.ps1 / release-check.js 共用 scripts\lib\secret-scan.js 的判定逻辑，
所以「真 Key」的判定不会三处漂移。

用法：
  powershell -File scripts\scrub-secrets.ps1 -Dir C:\some\copy           # 只报告
  powershell -File scripts\scrub-secrets.ps1 -Dir C:\some\copy -Apply    # 报告 + 替换
  powershell -File scripts\scrub-secrets.ps1 -Dir C:\some\copy -Apply -Placeholder '<REDACTED>'
#>
param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [switch]$Apply,
  [string]$Placeholder = '<REDACTED>',
  [string]$NodeExe = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $NodeExe) { $NodeExe = Join-Path $root 'runtime\node.exe' }
if (-not (Test-Path $NodeExe)) { $NodeExe = 'node' }
$scanner = Join-Path $root 'scripts\lib\secret-scan.js'

$target = (Resolve-Path -LiteralPath $Dir).Path
Write-Host "扫描目录：$target"
$json = & $NodeExe $scanner --dir $target --json
if ($LASTEXITCODE -ne 0) { throw '扫描器执行失败' }
$report = $json | ConvertFrom-Json
$real = @($report.findings | Where-Object { $_.real })

Write-Host ("扫描 {0} 个文本文件；命中 {1} 处，其中真凭据 {2} 处" -f $report.scannedFiles, @($report.findings).Count, $real.Count)
foreach ($f in @($real | Select-Object -First 30)) {
  Write-Host ("  [真] {0}:{1} {2} {3}" -f $f.file, $f.line, $f.kind, $f.token.Substring(0, [Math]::Min(12, $f.token.Length)) + '…')
}
if (@($real).Count -gt 30) { Write-Host ("  … 还有 {0} 处" -f (@($real).Count - 30)) }

if (-not $Apply) {
  Write-Host "`n只报告模式（未加 -Apply）：没有改动任何文件。要替换请加 -Apply。" -ForegroundColor Yellow
  if (@($real).Count) { exit 1 }
  exit 0
}

if (-not @($real).Count) { Write-Host "`n没有真凭据需要替换。" -ForegroundColor Green; exit 0 }

# 按文件分组，打印将要改动的文件与条数，再替换。
$byFile = @{}
foreach ($f in $real) {
  if (-not $byFile.ContainsKey($f.file)) { $byFile[$f.file] = [System.Collections.Generic.List[object]]::new() }
  $byFile[$f.file].Add($f)
}
Write-Host "`n将要改动以下文件（占位符：$Placeholder）：" -ForegroundColor Yellow
foreach ($kv in $byFile.GetEnumerator()) {
  Write-Host ("  {0}  —  {1} 处" -f $kv.Key, $kv.Value.Count)
}
Write-Host "`n确认替换请按 Y，其它键取消：" -ForegroundColor Yellow -NoNewline
$confirm = [Console]::ReadLine()
if ($confirm -ne 'Y' -and $confirm -ne 'y') { Write-Host "已取消，未改动任何文件。"; exit 0 }

$changed = 0
$replaced = 0
foreach ($kv in $byFile.GetEnumerator()) {
  $file = Join-Path $target $kv.Key
  # 用 .NET 读写并保留 BOM（项目里的 ps1 要求 UTF-8 BOM）
  $bytes = [System.IO.File]::ReadAllBytes($file)
  $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
  $text = if ($hasBom) { [System.Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3) } else { [System.Text.Encoding]::UTF8.GetString($bytes) }
  foreach ($f in $kv.Value) {
    # 同一个 token 可能在一行出现多次；逐 token 精确替换（Literal 替换，不当正则）
    $text = $text.Replace($f.token, $Placeholder)
    $replaced++
  }
  $outBytes = [System.Text.Encoding]::UTF8.GetBytes($text)
  if ($hasBom) {
    $bom = [byte[]](0xEF, 0xBB, 0xBF)
    [System.IO.File]::WriteAllBytes($file, ($bom + $outBytes))
  } else {
    [System.IO.File]::WriteAllBytes($file, $outBytes)
  }
  $changed++
}
Write-Host ("`n完成：改动 {0} 个文件，替换 {1} 处。" -f $changed, $replaced) -ForegroundColor Green
