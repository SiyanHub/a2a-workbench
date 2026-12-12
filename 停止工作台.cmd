@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node src\launcher.ts stop
if errorlevel 1 pause
