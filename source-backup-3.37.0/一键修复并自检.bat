@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ---- 鲸鲸 · 一键修复并自检（全套，中文） -------------------------------
rem 五步一起跑：环境 / 语音合成 / 语音识别（听语音）/ 看图 / 微信发送。
rem 第 5 步会真的给「文件传输助手」发一条测试消息：
rem   需要微信登录着、窗口能弹到最前面，并且先关掉「启动微信桥接」黑窗口
rem   （否则两个程序会抢同一个微信窗口，结果不准）。

set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set WECHATAUTO_RHYTHM=off
set HF_ENDPOINT=https://hf-mirror.com
set HF_HUB_DISABLE_XET=1
set HF_HUB_DISABLE_SYMLINKS_WARNING=1
set HTTP_PROXY=
set HTTPS_PROXY=
set ALL_PROXY=
set NO_PROXY=*

set PY=%~dp0runtime\python\python.exe
if not exist "%PY%" (
  echo [错误] 找不到 runtime\python\python.exe，请从项目根目录运行本脚本。
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   鲸鲸 · 一键修复并自检（全套）
echo ============================================================
echo   会依次检查：
echo     1. 环境        Node、config.json、各 Key、表情包素材
echo     2. 语音合成    真合成一句语音（不碰微信）
echo     3. 语音识别    把刚合成的语音转回文字（闭环验证）
echo     4. 看图        用内置测试图真调一次视觉模型
echo     5. 微信发送    给「文件传输助手」发一条测试消息并回读确认
echo.
echo   注意：第 5 步需要微信已登录、屏幕没锁，
echo         并先关掉「启动微信桥接」的黑窗口再跑。
echo ============================================================
echo.

"%PY%" -u "%~dp0scripts\selfcheck.py" %*

echo.
echo ============================================================
echo   自检结束。日志：
echo     data\uia-selftest.log   （微信发送细节）
echo     data\whale.log          （服务端）
echo ============================================================
pause
