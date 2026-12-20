@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"
title miao-shell - release build

set "OUT_DIR=%~dp0build-release"
set "INSTALL_DIR=%OUT_DIR%\installer"
set "PORTABLE_DIR=%OUT_DIR%\portable"
set "BUNDLE_DIR=%~dp0src-tauri\target\release\bundle"
set "RELEASE_EXE=%~dp0src-tauri\target\release\miao-shell.exe"

echo ============================================
echo  miao-shell - release build
echo  Output: installer + portable exe
echo ============================================
echo.

echo [1/4] Installing dependencies...
call pnpm install
if errorlevel 1 (
    echo [ERROR] Dependency installation failed.
    pause
    exit /b 1
)

echo.
echo [2/4] Building release bundle...
call pnpm tauri build
if errorlevel 1 (
    echo [ERROR] Tauri build failed.
    pause
    exit /b 1
)

echo.
echo [3/4] Preparing output directory: build-release
if not exist "%BUNDLE_DIR%" (
    echo [ERROR] Bundle directory not found:
    echo   %BUNDLE_DIR%
    pause
    exit /b 1
)
if not exist "%RELEASE_EXE%" (
    echo [ERROR] Portable exe not found:
    echo   %RELEASE_EXE%
    pause
    exit /b 1
)
if exist "%OUT_DIR%" rmdir /s /q "%OUT_DIR%"
mkdir "%INSTALL_DIR%"
mkdir "%PORTABLE_DIR%"

echo.
echo [4/4] Copying artifacts...

REM Installer: NSIS setup(.exe) + WiX(.msi); wildcard adapts to version changes
set "INSTALL_COUNT=0"
for %%f in ("%BUNDLE_DIR%\nsis\*.exe") do (
    if exist "%%f" (
        copy /y "%%f" "%INSTALL_DIR%\" >nul
        set /a INSTALL_COUNT+=1
    )
)
for %%f in ("%BUNDLE_DIR%\msi\*.msi") do (
    if exist "%%f" (
        copy /y "%%f" "%INSTALL_DIR%\" >nul
        set /a INSTALL_COUNT+=1
    )
)
if "!INSTALL_COUNT!"=="0" (
    echo [ERROR] No installer found in %BUNDLE_DIR%
    pause
    exit /b 1
)

REM Portable: copy release main exe directly, double-click to run, no external deps
copy /y "%RELEASE_EXE%" "%PORTABLE_DIR%\miao-shell.exe" >nul
if errorlevel 1 (
    echo [ERROR] Failed to copy portable exe.
    pause
    exit /b 1
)

echo.
echo ============================================
echo  Build finished.
echo ============================================
echo.
echo [Installer] %INSTALL_DIR%
dir /b "%INSTALL_DIR%\*.exe" "%INSTALL_DIR%\*.msi" 2>nul
echo.
echo [Portable] %PORTABLE_DIR%
dir /b "%PORTABLE_DIR%\*.exe" 2>nul
echo.
echo Output root: %OUT_DIR%
echo.
pause
