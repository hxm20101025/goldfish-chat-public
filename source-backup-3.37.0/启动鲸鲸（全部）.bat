@echo off
chcp 65001 >nul 2>nul
cd /d "%~dp0"
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"
title Jingjing - supervisor (close this window = stop server + bridge)
rem Manual start = user wants it running, clear the PAUSED flag left by 一键终止
if exist "data\PAUSED" del /q "data\PAUSED" >nul 2>&1
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\supervisor.ps1" %*
set "CODE=%ERRORLEVEL%"
echo.
echo Supervisor exited with code %CODE%.
pause >nul
exit /b %CODE%
