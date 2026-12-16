@echo off
chcp 65001 >nul 2>nul
cd /d "%~dp0"
title 鲸鲸 · 抖音桥接

rem 用包里自带的 node（发行包里 runtime\node.exe），没有就退回系统 node
set "NODE=%~dp0runtime\node.exe"
if not exist "%NODE%" set "NODE=node"
where node >nul 2>nul
if errorlevel 1 if /i "%NODE%"=="node" (
  echo   [!] 没找到 Node.js，也没有自带运行环境。
  echo       装一下 Node 22 以上：https://nodejs.org/  （安装时一路下一步）
  echo       装完再双击这个文件。
  pause
  exit /b 1
)

rem 本机代理关掉时残留的 HTTPS_PROXY 会让请求全部失败
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

if exist "data\PAUSED" (
  echo   [!] 检测到 data\PAUSED：鲸鲸服务现在是停着的，
  echo       抖音桥接要靠它生成回复。先双击「启动鲸鲸（全部）.bat」，再回来跑这个。
  echo.
)

echo ================================================================
echo   抖音私信桥接
echo   ------------------------------------------------------------
echo   第一次跑：会打开一个 Edge 窗口停在抖音首页，用手机抖音
echo   扫屏幕上的二维码登录。登录态存在 data\douyin-profile，
echo   以后不用再扫（除非你删了这个目录）。
echo.
echo   登录完就可以把窗口最小化，但别关——关掉就没法收发私信了。
echo   想先看看能不能读到会话：  %~nx0 --list
echo   只演练不真发：             %~nx0 --dry-run
echo   关掉这个黑窗口 = 停止抖音桥接
echo ================================================================
echo.

"%NODE%" examples\douyin_bridge.mjs %*

echo.
echo 抖音桥接已退出（上面是最后的原因）。
echo 如果是「等你扫码」超时：窗口还开着的话，扫完再跑一次这个文件就行。
pause
