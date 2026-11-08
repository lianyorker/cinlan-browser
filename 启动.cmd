@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set NODE=%~dp0runtime\node.exe
if not exist "%NODE%" set NODE=node

echo.
echo   Cinlan Browser
echo   ----------------------------------------
echo   正在启动 API 服务（没有管理界面）。
echo   关闭这个窗口即停止服务。
echo.

"%NODE%" src\main.mjs %*

if errorlevel 1 (
  echo.
  echo   启动失败，按任意键退出。
  pause >nul
)
endlocal
