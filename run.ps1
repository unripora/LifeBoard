# ============================================================
#  LifeBoard 桌面端启动（兼容入口）
#
#  启动逻辑已统一到 run.bat：纯批处理，不受 PowerShell 执行策略与
#  杀软影响，结束（包括失败）时窗口一定停留，报错能看清。
#  原来那种双击 .ps1 一闪就关的窗口，正是这次要解决的问题。
#
#  这份脚本只做转发，保留是为了不打断已有的命令行习惯：
#    .\run.ps1 -Clean / -BuildOnly / -NoBuild / -NoPause
# ============================================================

$bat = Join-Path $PSScriptRoot 'run.bat'

if (-not (Test-Path $bat)) {
    Write-Host "找不到 run.bat，它应与 run.ps1 放在同一目录：$PSScriptRoot" -ForegroundColor Red
    exit 1
}

# 参数原样交给 run.bat 解析，避免两处各写一份参数逻辑后漂移
& $bat @args
exit $LASTEXITCODE
