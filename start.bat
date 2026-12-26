@echo off
chcp 65001 >nul
setlocal
title 实时耳返 · 本地监听台
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [未找到 Node.js]
  echo 需要 Node.js 18 或更高版本才能启动本地服务。
  echo 请前往 https://nodejs.org/zh-cn 下载 LTS 版本，安装后重新双击本文件。
  echo.
  pause
  exit /b 1
)

node server.mjs --open
if errorlevel 1 (
  echo.
  echo 本地服务未能正常启动，请查看上面的错误信息。
  pause
)
endlocal
