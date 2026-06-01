@echo off
title St. Albert Library — Stop Server
echo.
echo  Stopping St. Albert Library Server...
for /f "tokens=5" %%p in ('netstat -aon ^| findstr :3000 2^>nul') do (
    taskkill /F /PID %%p >nul 2>&1
)
echo  [OK] Server stopped.
echo.
pause
