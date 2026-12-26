@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 图片打标器

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] 未找到 Node.js。请先安装 Node.js 18 或更高版本：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo 正在启动图片打标器...（关闭本窗口或按 Ctrl+C 即可停止）
echo.
node server.js

echo.
echo 服务已退出。若上方有错误信息请按提示处理。
pause
