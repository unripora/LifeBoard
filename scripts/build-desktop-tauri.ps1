# LifeBoard desktop build entry (Windows x64)
#
# Prerequisites:
#   - Node.js + npm (web build)
#   - JDK 21 on PATH or JAVA_HOME (Kotlin core + jpackage)
#   - Rust toolchain + Tauri CLI:  cargo install tauri-cli --version "^2"
#   - WebView2 runtime on the target machine
#
# Flow: web build -> JVM compile + prepareCore -> Tauri resource/build -> MSI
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

    Write-Host ">> [2/3] Compile Kotlin core and emit classpath"
    & "$root\gradlew.bat" ":desktop:prepareCore" "--console=plain"
    if ($LASTEXITCODE -ne 0) { throw "prepareCore failed" }

    Write-Host ">> [3/3] Build Tauri shell and MSI"
    Push-Location src-tauri
    cargo tauri build
    if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
    Pop-Location

    Write-Host "Done. MSI is under src-tauri/target/release/bundle/msi/"
}
finally {
    Pop-Location -ErrorAction SilentlyContinue
}
