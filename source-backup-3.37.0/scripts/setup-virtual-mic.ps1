# 让鲸鲸的语音条「像真麦克风一样」出声：装虚拟声卡（VB-CABLE）
#
# 原理：装了虚拟声卡之后，桥接会把合成好的语音直接「播进」虚拟声卡的输入端，
#       再把微信的麦克风选成虚拟声卡的输出端 —— 微信以为自己在录音，
#       其实录到的是干净、没有环境噪音的合成语音。
#
# 这个脚本不会偷偷装驱动（装驱动要管理员权限，会弹 UAC），它只做两件事：
#   1. 检查机器上有没有 CABLE Input / CABLE Output;
#   2. 没有的话，告诉你装什么、装完怎么选，并帮你把下载页打开。
#
# 用法（普通 PowerShell 就行，不需要管理员）：
#   powershell -ExecutionPolicy Bypass -File scripts\setup-virtual-mic.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup-virtual-mic.ps1 -OpenPage

param(
    [switch]$OpenPage,
    [string]$PlayName = "CABLE Input",
    [string]$RecName = "CABLE Output"
)

$ErrorActionPreference = "Stop"
$log = { param($msg) Write-Host ("[" + (Get-Date -Format "HH:mm:ss") + "] " + $msg) }

function Get-AudioEndpoints {
    try {
        return @(Get-PnpDevice -Class AudioEndpoint -Status OK -ErrorAction Stop |
            Select-Object -ExpandProperty FriendlyName)
    } catch {
        return @()
    }
}

$names = Get-AudioEndpoints
$hasPlay = @($names | Where-Object { $_ -like "*$PlayName*" }).Count -gt 0
$hasRec = @($names | Where-Object { $_ -like "*$RecName*" }).Count -gt 0

& $log "当前音频设备："
if ($names.Count -eq 0) {
    & $log "  （读不到设备列表，可能是权限或服务问题）"
} else {
    foreach ($n in $names) { & $log ("  - " + $n) }
}

if ($hasPlay -and $hasRec) {
    & $log "已经装好虚拟声卡了（$PlayName / $RecName）。接下来只差微信里的两下设置："
    & $log "  1) 微信 → 设置 → 通用设置 → 语音/视频 → 麦克风，选「$RecName」"
    & $log "  2) 回到鲸鲸的 config.json，把 wechat.micMode 设成 ""virtual"""
    & $log "然后跑一次自检：runtime\python\python.exe examples\wechatauto_bridge.py --test-voice `"主人在吗`""
    exit 0
}

& $log "没找到虚拟声卡（$PlayName / $RecName 都没有）。"
& $log ""
& $log "装一个就行，二选一："
& $log "  A. VB-CABLE（免费，最省事）：https://vb-audio.com/Cable/"
& $log "     下载 VBCABLE_Driver_Pack43.zip → 解压 → 右键 VBCABLE_Setup_x64.exe → 以管理员身份运行 → Install"
& $log "     装完重启一次电脑。"
& $log "  B. 已经装了 Voicemeeter 的话，用它的 VoiceMeeter Input / Output 也行，"
& $log "     那就在 config.json 里把 wechat.micPlayName / micRecName 改成对应名字。"
& $log ""
& $log "装完之后："
& $log "  1) 微信 → 设置 → 通用设置 → 语音/视频 → 麦克风，选「$RecName」"
& $log "  2) config.json 里 wechat.micMode = ""virtual""（现在是 auto，装了会自动用上）"
& $log "  3) 自检：runtime\python\python.exe examples\wechatauto_bridge.py --list-audio"
& $log "     应该能看到「$PlayName / $RecName」，并且「语音路线会走：virtual」"
& $log ""
& $log "没装虚拟声卡也能用：默认会把语音外放出来，让真麦克风拾音（声音会闷一点，别戴耳机）。"

if ($OpenPage) {
    try {
        Start-Process "https://vb-audio.com/Cable/"
        & $log "已经把下载页打开了。"
    } catch {
        & $log ("打开浏览器失败：" + $_.Exception.Message)
    }
}
