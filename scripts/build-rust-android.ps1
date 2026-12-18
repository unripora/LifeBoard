# 构建 Android 侧 Rust 核心产物（Phase 6.1）
#
# 做两件事：
# 1. 交叉编译 `liblifeboard_core.so` 到 `build/rust-jni/<abi>/`（已忽略），供 Gradle 打进 APK；
# 2. 用 uniffi-bindgen 生成 Kotlin 绑定到 `app/src/uniffi/java/`（随仓库提交，
#    这样 Android 构建不依赖 Rust/NDK；绑定每次由本脚本重生成，禁止手改）。
#
# 前置：
# - 已安装 Rust 工具链与目标（脚本检测缺失会提示 `rustup target add ...`）；
# - 已安装 Android NDK（读 `ANDROID_NDK_HOME` / `ANDROID_NDK_ROOT` /
#   `local.properties` 的 `ndk.dir` / SDK 目录下的 `ndk/<version>`）；
# - 已安装 LLVM（提供 libclang.dll，供 rama-boring-sys 的 bindgen 生成绑定；
#   设置 LIBCLANG_PATH 指向其 bin 目录或含 libclang.dll 的目录即可）。
#
# 16KB page size：Android 15 起要求原生库按 16KB 对齐，链接参数固定
# `-Wl,-z,max-page-size=16384`，不要删。
#
# 用法：
#   powershell -File scripts/build-rust-android.ps1
#   powershell -File scripts/build-rust-android.ps1 -Abis arm64-v8a -Profile debug

param(
    [string]$Abis = "arm64-v8a,armeabi-v7a",
    [ValidateSet("debug", "release")]
    [string]$Profile = "release",
    [switch]$SkipBindings
)

$ErrorActionPreference = "Stop"
$repo = Resolve-Path (Join-Path $PSScriptRoot "..")
$crate = Join-Path $repo "rust/lifeboard-core"
$targetDir = Join-Path $repo "build/tauri-target"
$jniRoot = Join-Path $repo "build/rust-jni"
$kotlinOut = Join-Path $repo "app/src/uniffi/java"
$minApi = 29

function Resolve-Ndk {
    foreach ($name in @("ANDROID_NDK_HOME", "ANDROID_NDK_ROOT")) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value -and (Test-Path $value)) { return (Resolve-Path $value).Path }
    }
    $localProperties = Join-Path $repo "local.properties"
    if (Test-Path $localProperties) {
        $line = Select-String -Path $localProperties -Pattern '^ndk\.dir=(.+)$' | Select-Object -First 1
        if ($line) {
            $path = $line.Matches[0].Groups[1].Value.Trim()
            if (Test-Path $path) { return (Resolve-Path $path).Path }
        }
    }
    $sdkCandidates = @()
    if ($env:ANDROID_HOME) { $sdkCandidates += $env:ANDROID_HOME }
    if ($env:ANDROID_SDK_ROOT) { $sdkCandidates += $env:ANDROID_SDK_ROOT }
    if ($env:LOCALAPPDATA) { $sdkCandidates += (Join-Path $env:LOCALAPPDATA "Android/Sdk") }
    foreach ($sdk in $sdkCandidates) {
        $ndkDir = Join-Path $sdk "ndk"
        if (Test-Path $ndkDir) {
            $latest = Get-ChildItem $ndkDir -Directory | Sort-Object Name -Descending | Select-Object -First 1
            if ($latest) { return $latest.FullName }
        }
    }
    throw "找不到 Android NDK：请设置 ANDROID_NDK_HOME，或在 local.properties 写 ndk.dir"
}

# ABI → Rust target + NDK clang 前缀
$abiMap = @{
    "arm64-v8a"   = @{ Triple = "aarch64-linux-android"; Clang = "aarch64-linux-android"; SysrootLib = "aarch64-linux-android" }
    "armeabi-v7a" = @{ Triple = "armv7-linux-androideabi"; Clang = "armv7a-linux-androideabi"; SysrootLib = "arm-linux-androideabi" }
    # x86_64 只用于模拟器/真机测试镜像，不进内测分发
    "x86_64"      = @{ Triple = "x86_64-linux-android"; Clang = "x86_64-linux-android"; SysrootLib = "x86_64-linux-android" }
}

$ndk = Resolve-Ndk
$toolchain = Join-Path $ndk "toolchains/llvm/prebuilt/windows-x86_64/bin"
$installedTargets = & rustup target list --installed 2>$null
$requested = $Abis.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }

foreach ($abi in $requested) {
    if (-not $abiMap.ContainsKey($abi)) {
        throw "不支持的 ABI：$abi（可选：$($abiMap.Keys -join ', ')）"
    }
    $triple = $abiMap[$abi].Triple
    if ($installedTargets -notcontains $triple) {
        throw "缺少 Rust 目标 $triple，请先执行：rustup target add $triple"
    }

    $clang = Join-Path $toolchain ("{0}{1}-clang.cmd" -f $abiMap[$abi].Clang, $minApi)
    $clangxx = Join-Path $toolchain ("{0}{1}-clang++.cmd" -f $abiMap[$abi].Clang, $minApi)
    if (-not (Test-Path $clang)) {
        throw "找不到 NDK 链接器：$clang（检查 NDK 版本是否包含 API $minApi）"
    }

    $envVar = "CARGO_TARGET_" + ($triple.ToUpper() -replace "-", "_") + "_LINKER"
    Set-Item -Path "Env:$envVar" -Value $clang
    # rusqlite 的 bundled SQLite / BoringSSL 的 C/C++ 由 cc crate 编译，必须同时给出目标
    # 编译器与归档器，否则它会退回宿主 cl.exe，交叉编译在 C/C++ 阶段就失败。
    Set-Item -Path "Env:CC_$triple" -Value $clang
    if (Test-Path $clangxx) {
        Set-Item -Path "Env:CXX_$triple" -Value $clangxx
    }
    Set-Item -Path "Env:AR_$triple" -Value (Join-Path $toolchain "llvm-ar.exe")
    $env:RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384"
    # rama-boring-sys 的 CMake 构建会自动注入 CMAKE_TOOLCHAIN_FILE 与
    # CMAKE_C_COMPILER_TARGET，两者对 NDK 27 的 android.toolchain.cmake 会互相冲突：
    # - android-legacy 需要 ANDROID_ABI 但 build.rs 没传，默认按 armv7 拼 flags，失败；
    # - android.toolchain 又被 build.rs 的 CMAKE_C_COMPILER_TARGET 覆盖成不带 API 的
    #   target，clang 收不到 API 级别库目录，链接报 crtbegin_dynamic.o 找不到。
    # 这里显式设 CMAKE_TOOLCHAIN_FILE 让 build.rs 直接让我们指定工具链（跳过其 target
    # 注入），并通过 wrapper 把 ANDROID_ABI / ANDROID_PLATFORM 以 CMake 变量注入。
    $env:CMAKE_TOOLCHAIN_FILE = Join-Path $repo "scripts/android-toolchain-wrapper.cmake"
    $env:ANDROID_ABI = $abi
    $env:ANDROID_PLATFORM = "android-$minApi"
    $env:ANDROID_NDK_HOME = $ndk
    $env:ANDROID_SDK_ROOT = Split-Path (Split-Path $ndk) -Parent
    $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT
    # rama-boring-sys 用 bindgen（libclang 前端）解析 BoringSSL 头文件，只传了 --sysroot。
    # NDK 的 sysroot 里没有 stddef.h（它在 clang 内置资源目录 lib/clang/<ver>/include 下），
    # 解析报 `stddef.h file not found`。用 BINDGEN_EXTRA_CLANG_ARGS 把该目录补进 include 路径。
    $clangInclude = Get-ChildItem (Join-Path $ndk "toolchains/llvm/prebuilt/windows-x86_64/lib/clang") -Directory |
        Sort-Object Name -Descending | Select-Object -First 1 |
        ForEach-Object { Join-Path $_.FullName "include" }
    if ($clangInclude -and (Test-Path $clangInclude)) {
        $env:BINDGEN_EXTRA_CLANG_ARGS = "-I$clangInclude"
        # clang 前端会把 CPATH 当作额外的系统头搜索路径（等价于 -ipath），
        # 作为 BINDGEN_EXTRA_CLANG_ARGS 之外的兜底。
        $env:CPATH = $clangInclude
    }

    Write-Host "[rust-android] 编译 $abi（$triple, $Profile）"
    $profileFlag = if ($Profile -eq "release") { "--release" } else { "" }
    $cargoArgs = @("build", "--manifest-path", (Join-Path $crate "Cargo.toml"), "--lib", "--target", $triple)
    if ($profileFlag) { $cargoArgs += $profileFlag }
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) { throw "cargo build 失败：$abi" }

    $compiled = Join-Path $targetDir "$triple/$Profile/liblifeboard_core.so"
    if (-not (Test-Path $compiled)) { throw "未找到产物：$compiled" }

    $destDir = Join-Path $jniRoot $abi
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    Copy-Item $compiled (Join-Path $destDir "liblifeboard_core.so") -Force
    Write-Host "[rust-android] 已输出 $destDir/liblifeboard_core.so"

    # BoringSSL 用 C++ 链接，产物动态依赖 libc++_shared.so；Rust 构建不会自动把它放进
    # APK，必须从 NDK sysroot 一并拷贝，否则 Android 12+ 严格命名空间下 dlopen 失败
    # （UnsatisfiedLinkError: library "libc++_shared.so" not found）。
    $cxxShared = Join-Path $ndk "toolchains/llvm/prebuilt/windows-x86_64/sysroot/usr/lib/$($abiMap[$abi].SysrootLib)/libc++_shared.so"
    if (-not (Test-Path $cxxShared)) {
        throw "找不到 NDK libc++_shared.so：$cxxShared"
    }
    Copy-Item $cxxShared (Join-Path $destDir "libc++_shared.so") -Force
    Write-Host "[rust-android] 已输出 $destDir/libc++_shared.so"
}

if (-not $SkipBindings) {
    # 交叉编译的 RUSTFLAGS/CC 不能带进宿主侧 bindgen 构建：
    # MSVC link.exe 不认识 `-Wl,-z,max-page-size=16384`，会刷 LNK4044 警告。
    Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
    foreach ($abi in $requested) {
        $triple = $abiMap[$abi].Triple
        Remove-Item "Env:CC_$triple" -ErrorAction SilentlyContinue
        Remove-Item "Env:AR_$triple" -ErrorAction SilentlyContinue
    }
    $library = Join-Path $targetDir "aarch64-linux-android/$Profile/liblifeboard_core.so"
    if (-not (Test-Path $library)) {
        throw "生成绑定需要 arm64 产物：$library（请包含 arm64-v8a）"
    }
    New-Item -ItemType Directory -Force -Path $kotlinOut | Out-Null
    Write-Host "[rust-android] 生成 Kotlin 绑定"
    Push-Location $crate
    try {
        & cargo run --quiet --bin uniffi-bindgen -- generate `
            --library $library --language kotlin --out-dir $kotlinOut --no-format
        if ($LASTEXITCODE -ne 0) { throw "uniffi-bindgen 失败" }
    }
    finally {
        Pop-Location
    }
    Write-Host "[rust-android] 绑定已输出 $kotlinOut"
}

Write-Host "[rust-android] 完成"
