@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] 未找到 Node.js。请先安装 Node.js 18 或更高版本：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

rem 在独立的最小化控制台窗口里启动服务，这样本窗口关闭后服务仍然运行。
start "" /min node server.js >> server.log 2>&1

echo 图片打标器已启动。
echo   浏览器会自动打开界面；若没有，请查看 server.log 里的地址。
echo   任务栏中有一个最小化的「node」窗口，那就是正在运行的服务。
echo   停止服务：双击 停止打标器.bat，或关闭那个最小化窗口。
echo   日志文件：%~dp0server.log
echo.
timeout /t 5 >nul
