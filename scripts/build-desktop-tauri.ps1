# LifeBoard desktop build entry (Windows x64)
#
# Prerequisites:
#   - Node.js + npm (web build)
#   - Rust toolchain + Tauri CLI:  cargo install tauri-cli --version "^2"
#   - WebView2 runtime on the target machine
#   - lifeboard-js.dll (JS 插件运行时)，缺失时用 tools/build-quickjs-desktop.ps1 生成
#
# Flow: web build -> check JS engine dll -> Tauri build -> MSI
# Dev debugging: run web dev server, then `cd src-tauri; cargo tauri dev`.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host ">> [1/3] Build web bundle"
    Push-Location web
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "web build failed" }
    Pop-Location

    Write-Host ">> [2/3] Check JS engine dll"
    $dll = Join-Path $root "js-engine\src\desktopMain\resources\win32-x86-64\lifeboard-js.dll"
    if (-not (Test-Path $dll)) {
        throw "缺少 lifeboard-js.dll，请先运行 tools/build-quickjs-desktop.ps1"
    }

    Write-Host ">> [3/3] Build Tauri shell and MSI"
    Push-Location src-tauri
    cargo tauri build
    if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
    Pop-Location

    Write-Host "Done. MSI is under build/tauri-target/release/bundle/msi/"
}
finally {
    Pop-Location -ErrorAction SilentlyContinue
}
