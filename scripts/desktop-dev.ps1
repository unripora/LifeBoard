# LifeBoard desktop dev (WebView2 + vite HMR)
#
# 为什么不用重编 exe：
#   `cargo tauri build` 会打开 custom-protocol 特性，把 web/dist 嵌进二进制，
#   于是前端一改就得重新构建。开发态直接 `cargo run`（不带该特性）时，
#   Tauri 会加载 tauri.conf.json 的 devUrl（127.0.0.1:5173），前端由 vite 热更新。
#   只有改 Rust 才需要重新编译。
#
# 用法：
#   .\scripts\desktop-dev.ps1                 # 直接起
#   .\scripts\desktop-dev.ps1 -DebugPort 19223  # 同时开 WebView2 远程调试（CDP）
#
# 前置：web/node_modules 已安装；WebView2 运行时可用。

param(
    [int]$DebugPort = 0
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if ($DebugPort -gt 0) {
    # 仅影响本进程树，不改用户环境变量
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$DebugPort"
    Write-Host ">> WebView2 devtools: http://127.0.0.1:$DebugPort/json"
}

Write-Host ">> [1/2] Start web dev server (vite, 127.0.0.1:5173)"
$web = Start-Process -FilePath "npm.cmd" -ArgumentList "run", "dev" `
    -WorkingDirectory (Join-Path $root "web") -PassThru -WindowStyle Hidden

try {
    Write-Host ">> [2/2] cargo run (devUrl mode, no custom-protocol)"
    Push-Location $root
    try {
        cargo run --manifest-path (Join-Path $root "src-tauri\Cargo.toml")
        if ($LASTEXITCODE -ne 0) { throw "cargo run failed" }
    }
    finally {
        Pop-Location
    }
}
finally {
    # 窗口关闭或构建失败时，别把 vite 留在后台
    if ($web -and -not $web.HasExited) { Stop-Process -Id $web.Id -Force -ErrorAction SilentlyContinue }
}
