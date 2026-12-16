@echo off
chcp 65001 >nul 2>nul
cd /d "%~dp0"
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"

rem A stale HTTPS_PROXY when the local proxy is off makes model/voice calls fail
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

rem Jingjing 3.37.0 (current version): this starts BOTH the server and the WeChat bridge,
rem under scripts\supervisor.ps1 (auto-restart on crash, health checks).
title 鲸鲸 - 服务与微信桥接（守护中）
if exist "data\PAUSED" del /q "data\PAUSED" >nul 2>&1
rem 自动开浏览器由服务就绪后触发，不在守护启动前抢跑：
rem   server.js:6592 在监听起来 400ms 后开一次（唯一实际触发点）。
rem   早期版本在守护启动前 start 浏览器，慢机器会停在「无法访问此网站」，故移除。
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\supervisor.ps1" %*
set "CODE=%ERRORLEVEL%"
echo.
echo 守护进程已退出（代码 %CODE%）。按任意键关闭窗口。
pause >nul
exit /b %CODE%
