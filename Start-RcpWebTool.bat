@echo off
title Crediff RCP Web Tool
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
rem Ask any running copy to stop politely, then stop a leftover node copy on port 4173
powershell -NoProfile -Command "try { Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4173/api/shutdown -ContentType application/json -Body '{}' -TimeoutSec 2 | Out-Null } catch {}" >nul 2>nul
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }" >nul 2>nul
timeout /t 1 /nobreak >nul
rem Open the browser once the server is up
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:4173'"
:run
set RCP_SUPERVISED=1
node server.js
if %errorlevel%==3 exit /b 0
echo.
echo Restarting (close this window to stop the RCP tool)...
timeout /t 2 >nul
goto run
