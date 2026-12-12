@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
echo 将检查两个客户端的登录状态，使用虚构资料执行一次双客户端联调，会消耗相应模型额度。
call codex.cmd login status >nul 2>&1
if errorlevel 1 (
  call codex.cmd login
  if errorlevel 1 goto problem
)
call claude.cmd auth status --json >nul 2>&1
if errorlevel 1 (
  call claude.cmd auth login
  if errorlevel 1 goto problem
)
node src\launcher.ts mixed
if errorlevel 1 goto problem
if not defined A2A_PORT set A2A_PORT=4737
start "" http://127.0.0.1:%A2A_PORT%/
exit /b 0
:problem
echo 登录或联调尚未完成，请检查上方信息。
pause
exit /b 1
