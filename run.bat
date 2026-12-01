@echo off
rem ============================================================
rem  LifeBoard desktop launcher (pure batch)
rem
rem  KEEP THIS FILE ASCII-ONLY, and do not add chcp here.
rem  cmd parses a batch file using the current console code page;
rem  non-ASCII text plus a mid-file chcp shifts the parse offset.
rem
rem  The desktop app is the Tauri shell (src-tauri) with the
rem  in-process Rust core. There is no Kotlin desktop module now.
rem
rem  Usage:
rem    run.bat            build web + shell, then launch
rem    run.bat -Clean     cargo clean first
rem    run.bat -BuildOnly build only, do not launch
rem    run.bat -NoBuild   launch the existing build, skip building
rem    run.bat -NoPause   do not wait for a key at the end
rem ============================================================
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title LifeBoard launcher

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "TAURI=%ROOT%\src-tauri"
set "DLL=%ROOT%\js-engine\src\desktopMain\resources\win32-x86-64\lifeboard-js.dll"

set "DO_CLEAN=0"
set "BUILD_ONLY=0"
set "SKIP_BUILD=0"
set "NO_PAUSE=0"
set "CODE="

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="-clean" (set "DO_CLEAN=1" & shift & goto :parse_args)
if /i "%~1"=="-buildonly" (set "BUILD_ONLY=1" & shift & goto :parse_args)
if /i "%~1"=="-nobuild" (set "SKIP_BUILD=1" & shift & goto :parse_args)
if /i "%~1"=="-nopause" (set "NO_PAUSE=1" & shift & goto :parse_args)
if /i "%~1"=="-h" goto :usage
if /i "%~1"=="-?" goto :usage
if /i "%~1"=="--help" goto :usage
echo    [WARN] unknown argument ignored: %~1
shift
goto :parse_args
:args_done

echo.
echo ==========================================
echo   LifeBoard  desktop launcher
echo ==========================================

if not exist "%TAURI%\Cargo.toml" (
    echo.
    echo    [ERROR] src-tauri not found. Put run.bat in the project root:
    echo    "%ROOT%"
    goto :fail
)
if not exist "%DLL%" (
    echo.
    echo    [ERROR] missing lifeboard-js.dll
    echo    Run tools\build-quickjs-desktop.ps1 first.
    goto :fail
)

if "%SKIP_BUILD%"=="1" goto :launch

if "%DO_CLEAN%"=="1" (
    call :step "Cleaning Tauri build cache"
    call cargo clean --manifest-path "%TAURI%\Cargo.toml"
    if errorlevel 1 (
        echo    [FAILED] Clean failed.
        goto :fail
    )
)

call :step "Building web bundle"
pushd "%ROOT%\web"
call npm run build
set "CODE=!ERRORLEVEL!"
popd
if not "!CODE!"=="0" (
    echo    [FAILED] Web build failed.
    goto :fail
)

call :step "Building shell (first run is slow, then incremental)"
rem custom-protocol: load the bundled web/dist instead of devUrl (same as cargo tauri build)
call cargo build --manifest-path "%TAURI%\Cargo.toml" --features custom-protocol
if errorlevel 1 (
    echo    [FAILED] Shell build failed. The first error line above is the reason.
    goto :fail
)
echo    [OK] Build passed

if "%BUILD_ONLY%"=="1" (
    echo.
    echo    Build-only mode, done.
    set "CODE=0"
    goto :done
)

:launch
if "%SKIP_BUILD%"=="1" echo    [HINT] skipping build, launching existing binary
call :kill_old

call :step "Launching shell"
echo    A window will open; close it to quit.
echo.
call cargo run --manifest-path "%TAURI%\Cargo.toml" --features custom-protocol
set "CODE=!ERRORLEVEL!"
echo.
if "!CODE!"=="0" (
    echo    App exited normally.
) else (
    echo    App exited abnormally, exit code !CODE!
)
goto :done

:done
if "%NO_PAUSE%"=="1" exit /b %CODE%
echo.
echo    Press any key to close this window...
pause >nul
exit /b %CODE%

:fail
if not defined CODE set "CODE=1"
if "%NO_PAUSE%"=="1" exit /b %CODE%
echo.
echo    Startup failed, press any key to close this window...
pause >nul
exit /b %CODE%

:step
echo.
echo ^>^> %~1
goto :eof

rem Kill the running Tauri shell by image name.
:kill_old
tasklist /fi "imagename eq lifeboard-shell.exe" 2>nul | findstr /i "lifeboard-shell.exe" >nul
if not errorlevel 1 (
    echo.
    echo ^>^> Closing running instance
    taskkill /f /im lifeboard-shell.exe >nul 2>&1
    ping -n 2 127.0.0.1 >nul
)
goto :eof

:usage
echo Usage:
echo   run.bat            build web + shell, then launch
echo   run.bat -Clean     cargo clean first
echo   run.bat -BuildOnly build only, do not launch
echo   run.bat -NoBuild   launch the existing build, skip building
echo   run.bat -NoPause   do not wait for a key at the end
exit /b 0
