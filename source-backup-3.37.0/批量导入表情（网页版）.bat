@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE="

rem 1) PATH 里有 node 就直接用
where node >nul 2>nul
if %errorlevel%==0 set "NODE_EXE=node"

rem 2) 找 WorkBuddy 自带的 node（版本号目录，取最后一个）
if not defined NODE_EXE (
  for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
    if exist "%%D\node.exe" set "NODE_EXE=%%D\node.exe"
  )
)

rem 3) 找系统安装的 node
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo.
  echo [ERROR] Node.js not found. Install Node.js from https://nodejs.org
  echo.
  pause
  exit /b 1
)

echo Starting sticker batch importer...
echo Node: %NODE_EXE%
echo Keep this window open. Close it to stop the server.
echo.
"%NODE_EXE%" "tools\sticker-batch-import\server.js"
echo.
echo Server stopped.
pause
