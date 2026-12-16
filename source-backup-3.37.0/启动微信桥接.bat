@echo off
chcp 65001 >nul 2>nul
cd /d "%~dp0"
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"

rem Prefer the bundled runtime; the supervisor picks it up by itself, this is
rem only here so a broken/missing runtime gives a readable hint instead of a
rem window that flashes and disappears.
set "PY=%~dp0runtime\python\python.exe"
if not exist "%PY%" set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
where python >nul 2>nul
if errorlevel 1 if /i "%PY%"=="python" (
  echo   [!] 没找到 Python，也没有 Python 运行环境。
  echo       装一下 Python 3.12: https://www.python.org/downloads/  （安装时勾选 Add to PATH）
  echo       装完再双击这个文件。
  pause
  exit /b 1
)

rem A stale HTTPS_PROXY when the local proxy is off makes model/voice calls fail
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

rem Manual start = user wants it running, clear the PAUSED flag from 一键终止
if exist "data\PAUSED" del /q "data\PAUSED" >nul 2>&1

rem Jingjing 3.37.0 (current version): the bridge is supervised together with the server, so this
rem file starts the same stack as 启动鲸鱼娘.bat. Kept so old shortcuts work.
title Jingjing - WeChat bridge (supervised)
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\supervisor.ps1" %*
set "CODE=%ERRORLEVEL%"
echo.
echo Supervisor exited with code %CODE%.
echo Log: data\supervisor.log / data\wechat-bridge-4x.log
pause >nul
exit /b %CODE%
