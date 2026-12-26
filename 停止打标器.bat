@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] 未找到 Node.js。
  echo.
  pause
  exit /b 1
)

node stop.js
echo.
timeout /t 2 >nul
