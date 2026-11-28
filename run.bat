@echo off
rem ============================================================
rem  LifeBoard desktop launcher (pure batch)
rem
rem  Why a .bat: double-clicking a .ps1 closes the window as soon
rem  as the script ends, so a quick failure flashes by unseen.
rem  This script always pauses at the end, failures included.
rem
rem  KEEP THIS FILE ASCII-ONLY, and do not add chcp here.
rem  cmd parses a batch file using the current console code page.
rem  Non-ASCII text (even inside rem lines) plus a mid-file chcp
rem  makes cmd read the file at a wrong offset, so the tail of a
rem  line gets executed as a command: "not recognized as an
rem  internal or external command". ASCII has no such risk.
rem
rem  Usage:
rem    run.bat            build and launch
rem    run.bat -Clean     clean desktop build cache first
rem    run.bat -BuildOnly build and check jars, do not launch
rem    run.bat -NoBuild   launch the existing build, skip compiling
rem    run.bat -NoPause   do not wait for a key at the end
rem
rem  Flow: compile -> kill old instance -> rebuild jars -> launch.
rem
rem  Why rebuild the jars: a successful compile does not mean the
rem  app runs the new code. :desktop:run puts jars on the classpath
rem  and Gradle may keep an up-to-date jar, so you get new classes
rem  against an old jar (ClassCastException, or edits that seem to
rem  do nothing). Deleting the jars first costs only a few seconds.
rem ============================================================
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title LifeBoard launcher

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "GRADLEW=%ROOT%\gradlew.bat"
set "SHARED_JAR=%ROOT%\shared\build\libs\shared-desktop.jar"
set "DESKTOP_JAR=%ROOT%\desktop\build\libs\desktop-desktop.jar"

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

if not exist "%GRADLEW%" (
    echo.
    echo    [ERROR] gradlew.bat not found. Put run.bat in the project root:
    echo    "%ROOT%"
    goto :fail
)

rem ---- pick a JDK when JAVA_HOME is not set ----
if not defined JAVA_HOME (
    for /d %%D in ("C:\Program Files\Java\jdk*") do (
        if not defined JAVA_HOME if exist "%%~fD\bin\java.exe" set "JAVA_HOME=%%~fD"
    )
    for /d %%D in ("C:\Program Files\Eclipse Adoptium\jdk*") do (
        if not defined JAVA_HOME if exist "%%~fD\bin\java.exe" set "JAVA_HOME=%%~fD"
    )
    if defined JAVA_HOME (
        echo    [HINT] JAVA_HOME not set, using: !JAVA_HOME!
    ) else (
        echo    [HINT] no JDK found, leaving it to Gradle
    )
)

if "%SKIP_BUILD%"=="1" goto :launch

if "%DO_CLEAN%"=="1" (
    call :step "Cleaning desktop build cache"
    call "%GRADLEW%" --daemon ":desktop:clean" --console=plain
    if errorlevel 1 (
        echo    [FAILED] Clean failed.
        goto :fail
    )
    echo    [OK] Cache cleaned
)

call :step "Compiling desktop module (first run is slow, then incremental)"
echo    Build output is below. On failure, look for the first line starting with e:
echo.
call "%GRADLEW%" --daemon ":desktop:compileKotlinDesktop" --console=plain
if errorlevel 1 (
    echo.
    echo    [FAILED] Compile failed. The e: lines above are the reason.
    echo    If the errors look cache-related, try: run.bat -Clean
    goto :fail
)
echo    [OK] Compile passed

call :kill_old

call :step "Rebuilding jars so the app runs the latest code"
if exist "%SHARED_JAR%" del /f /q "%SHARED_JAR%" >nul 2>&1
if exist "%DESKTOP_JAR%" del /f /q "%DESKTOP_JAR%" >nul 2>&1
if exist "%SHARED_JAR%" echo    [WARN] shared jar is locked, cannot delete (old instance still running?)
if exist "%DESKTOP_JAR%" echo    [WARN] desktop jar is locked, cannot delete (old instance still running?)
call "%GRADLEW%" --daemon ":shared:desktopJar" ":desktop:desktopJar" --console=plain
if errorlevel 1 (
    echo.
    echo    [FAILED] Building jars failed.
    goto :fail
)

if not exist "%SHARED_JAR%" (
    echo    [FAILED] jar not found after build: %SHARED_JAR%
    goto :fail
)
if not exist "%DESKTOP_JAR%" (
    echo    [FAILED] jar not found after build: %DESKTOP_JAR%
    goto :fail
)
for %%F in ("%SHARED_JAR%") do echo    [jar] %%~nxF  %%~tF
for %%F in ("%DESKTOP_JAR%") do echo    [jar] %%~nxF  %%~tF

if "%BUILD_ONLY%"=="1" (
    echo.
    echo    Build-only mode, done.
    set "CODE=0"
    goto :done
)

:launch
if "%SKIP_BUILD%"=="1" call :kill_old

call :step "Launching app"
echo    A window will open; close it to quit.
echo.
call "%GRADLEW%" --daemon ":desktop:run" --console=plain
set "CODE=!ERRORLEVEL!"
echo.
if "!CODE!"=="0" (
    echo    App exited normally.
) else (
    echo    App exited abnormally, exit code !CODE!
    echo    If Exception / Caused by appears above, that is the crash.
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

rem Kill the running desktop app. jps matches the main class, so it
rem only stops the app itself and never the Gradle daemon (also java.exe).
:kill_old
set "KILLED=0"
set "JPS="
if defined JAVA_HOME if exist "%JAVA_HOME%\bin\jps.exe" set "JPS=%JAVA_HOME%\bin\jps.exe"
if not defined JPS for %%J in (jps.exe) do if not defined JPS set "JPS=%%~$PATH:J"
if not defined JPS (
    echo    [HINT] jps not found, skipping old-instance cleanup
    goto :kill_old_end
)
set "JPS_OUT=%TEMP%\lifeboard-jps.txt"
"%JPS%" -l > "%JPS_OUT%" 2>nul
for /f "tokens=1,*" %%A in ('findstr /c:"com.lifeboard.desktop.MainKt" "%JPS_OUT%"') do (
    if "!KILLED!"=="0" (
        echo.
        echo ^>^> Closing running instance
        set "KILLED=1"
    )
    echo    Killing process %%A
    taskkill /f /pid %%A >nul 2>&1
)
if "!KILLED!"=="1" ping -n 3 127.0.0.1 >nul
:kill_old_end
del /f /q "%JPS_OUT%" >nul 2>&1
goto :eof

:usage
echo Usage:
echo   run.bat            build and launch
echo   run.bat -Clean     clean desktop build cache first
echo   run.bat -BuildOnly build and check jars, do not launch
echo   run.bat -NoBuild   launch the existing build, skip compiling
echo   run.bat -NoPause   do not wait for a key at the end
exit /b 0
