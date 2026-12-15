@echo off
title Crediff RCP - ChatGPT MCP Tunnel
cd /d "%~dp0"
where node >nul 2>nul || (
  echo Node.js is required. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Connect-ChatGPT.ps1"
if errorlevel 1 (
  echo.
  echo ChatGPT tunnel setup did not complete. Review the error above.
)
pause
