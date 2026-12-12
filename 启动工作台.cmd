@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node src\launcher.ts start
if errorlevel 1 (
  pause
  exit /b 1
)
if not defined A2A_PORT set A2A_PORT=4737
start "" http://127.0.0.1:%A2A_PORT%/
