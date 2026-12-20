@echo off
cd /d "%~dp0"

echo ============================================
echo  miao-shell - dev mode
echo ============================================
echo.

call pnpm tauri dev

if errorlevel 1 (
    echo.
    echo [ERROR] Dev mode exited with an error.
    pause
)
