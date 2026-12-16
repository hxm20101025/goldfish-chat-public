<#
一键出包：测试 → 发布自检 → 打两个 zip → 直接读 zip 验证关键字段。

为什么需要它：3.0.3 那次就是「源码里改好了，包里还是旧文件」，用户装完发现设置里没有功能。
这里强制：测试不过不出包、自检不过不出包、出完包再从 zip 里读文件校验。

用法：
  powershell -File scripts\build-release.ps1                          # 输出到默认目录
  powershell -File scripts\build-release.ps1 -OutDir D:\release -Version 3.0.5
#>
param(
  [string]$OutDir = 'C:\Users\<示例用户名>\Documents\deepseek-harness\default-workspace',
  [string]$RuntimeSource = '',   # 默认用本目录的 runtime\
  [switch]$SkipFull              # 只打源码包
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = Join-Path $root 'runtime\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
$rt = if ($RuntimeSource) { $RuntimeSource } else { Join-Path $root 'runtime' }

function Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }

Step '1/5 运行测试'
Push-Location $root
& $node --test 'tests/*.test.js' 2>&1 | Select-String -Pattern '^not ok|^# (tests|pass|fail)' | ForEach-Object { Write-Host "  $($_.Line)" }
if ($LASTEXITCODE -ne 0) { Pop-Location; throw '测试没通过，不出包' }

Step '2/5 暂存（排除 data / config.json / runtime / 日志）'
# 包名带完整版本号：以前写死 whale-girl-3.0，解压后谁也分不清 3.0.9 和 3.0.16，混用就把新修复盖掉了
$ver = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$pkgName = "whale-girl-$ver"
$pkgNameFull = "$pkgName-full"
Write-Host "  版本：$ver（包名 $pkgName）"
$build = Join-Path $env:TEMP ('whale-build-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$stage = Join-Path $build $pkgName
New-Item -ItemType Directory $stage -Force | Out-Null
# /XD 排除的目录：运行数据、日志、备份、内部审计/临时工作目录一律不进包。
# 这些目录里存着真实 API Key 的历史副本（实测 .workbuddy/backup-*/config.json 里有 3 把真 Key），
# 以前没排，等于把密钥随源码包一起发出去 —— 这是必须堵死的口子。
$rcArgs = @($root, $stage, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD',
  'data', 'runtime', 'wechatauto_db', 'wechatauto_logs', '__pycache__', 'whale-girl-*-full', 'backup',
  '_audit', '_audit-*', '.workbuddy', '_backup_*', '_backup-*', '_probe_*', 'newlife',
  'node_modules', '.git', 'dist', 'build',
  '/XF', 'config.json', 'config.before.json', 'config.now.json', 'config.*.json',
  '*.log', '*.png', '*.jpg', '*.bak', '*.bak-*', '*.bak_*', '*.corrupt-*', '*.snapshot', '*.zip', '*.tgz', '*.tar.gz')
robocopy @rcArgs | Out-Null
if ($LASTEXITCODE -ge 8) { Pop-Location; throw "robocopy 失败 $LASTEXITCODE" }

Step '3/5 发布自检（--release + 凭据扫描）'
Push-Location $stage
& (Join-Path $root 'runtime\node.exe') 'scripts\release-check.js' --release 2>&1 | Select-Object -Last 8 | ForEach-Object { Write-Host "  $_" }
if ($LASTEXITCODE -ne 0) { Pop-Location; Pop-Location; throw '发布自检不通过，不出包' }
& (Join-Path $root 'runtime\node.exe') (Join-Path $root 'scripts\lib\secret-scan.js') --dir $stage --fail-on-real 2>&1 | ForEach-Object { Write-Host "  $_" }
if ($LASTEXITCODE -ne 0) { Pop-Location; Pop-Location; throw '暂存目录扫出真实凭据，不出包' }
Pop-Location

Step '4/5 打包'
New-Item -ItemType Directory $OutDir -Force | Out-Null
$srcZip = Join-Path $OutDir ($pkgName + '.zip')
if (Test-Path $srcZip) { Remove-Item $srcZip -Force }
Compress-Archive -Path $stage -DestinationPath $srcZip -CompressionLevel Optimal
Write-Host ("  源码包：{0:N0} KB  →  {1}" -f ((Get-Item $srcZip).Length / 1KB), (Split-Path $srcZip -Leaf))
$fullZip = $null
if (-not $SkipFull) {
  $fullDir = Join-Path $build $pkgNameFull
  robocopy $stage $fullDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
  robocopy $rt (Join-Path $fullDir 'runtime') /E /NFL /NDL /NJH /NJS /NP | Out-Null
  Copy-Item (Join-Path $fullDir 'config.example.json') (Join-Path $fullDir 'config.json')
  $fullZip = Join-Path $OutDir ($pkgNameFull + '.zip')
  if (Test-Path $fullZip) { Remove-Item $fullZip -Force }
  & tar -a -cf $fullZip -C $build $pkgNameFull
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "tar 打包失败 $LASTEXITCODE" }
  Write-Host ("  完整包：{0:N1} MB  →  {1}" -f ((Get-Item $fullZip).Length / 1MB), (Split-Path $fullZip -Leaf))
}

Step '5/5 从 zip 里读文件复核（不信任磁盘）'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$checks = @(
  @{ entry = 'web/index.html'; needle = 'visionApiKey'; label = '看图 API 字段' },
  @{ entry = 'web/index.html'; needle = 'btnVisionTest'; label = '测试看图按钮' },
  @{ entry = 'server.js'; needle = '/api/vision/test'; label = '看图测试接口' },
  @{ entry = 'src/master.js'; needle = 'matchMaster'; label = '主人判定' },
  @{ entry = 'tools/uia-diag.py'; needle = 'QACCESSIBLE_ACTIVE_RVA_BY_VERSION'; label = 'UIA 诊断工具' }
)
foreach ($zipPath in @($srcZip, $fullZip) | Where-Object { $_ }) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  foreach ($c in $checks) {
    $e = $zip.Entries | Where-Object { $_.FullName -replace '\\', '/' -match ("/" + [regex]::Escape($c.entry) + '$') } | Select-Object -First 1
    if (-not $e) { throw "$(Split-Path $zipPath -Leaf) 里缺 $($c.entry)" }
    $sr = New-Object System.IO.StreamReader($e.Open()); $txt = $sr.ReadToEnd(); $sr.Close()
    if (-not $txt.Contains($c.needle)) { throw "$(Split-Path $zipPath -Leaf) 的 $($c.entry) 不含「$($c.label)」" }
  }
  # 凭据扫描：zip 里任一文本条目都不能带真 Key（光扫暂存目录不够 —— 不信任磁盘，也不信任打 zip 这一步）
  $realHits = 0
  foreach ($entry in $zip.Entries) {
    if ($entry.Length -gt 8MB) { continue }
    $name = $entry.FullName -replace '\\', '/'
    if ($name -notmatch '\.(js|cjs|json|md|txt|html?|css|ps1|bat|py|sh|ya?ml|toml|ini|env|xml)$') { continue }
    $sr = New-Object System.IO.StreamReader($entry.Open()); $text = $sr.ReadToEnd(); $sr.Close()
    foreach ($m in [regex]::Matches($text, 'sk-[A-Za-z0-9._-]{8,}|Authorization:\s*Bearer\s+sk-[A-Za-z0-9._-]{8,}')) {
      $tok = $m.Value
      # 合成夹具（sk-test-* / sk-should-not-* / sk-abcdefgh* …）不算真 Key；详见 scripts/lib/secret-scan.js
      if ($tok -match 'test|fake|dummy|example|sample|mock|placeholder|not-real|notreal|should-not|shouldnot|abcdefgh|123456|xxxx|legacy|shared') { continue }
      $realHits++
      if ($realHits -le 5) { Write-Host "    可疑条目：$name → $($tok.Substring(0,[Math]::Min(10,$tok.Length)))…" -ForegroundColor Red }
    }
  }
  if ($realHits -gt 0) { $zip.Dispose(); throw "$(Split-Path $zipPath -Leaf) 的 zip 里有 $realHits 处可疑真实 Key，不出包" }
  $zip.Dispose()
  Write-Host "  ✓ $(Split-Path $zipPath -Leaf) 通过 $($checks.Count) 项内容检查 + 凭据扫描"
}

Remove-Item $build -Recurse -Force -ErrorAction SilentlyContinue
Pop-Location
Write-Host "`n出包完成：$OutDir（版本 $ver）" -ForegroundColor Green
