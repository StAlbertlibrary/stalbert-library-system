@echo off
title St. Albert Library — Server
cd /d "C:\ALBY\"
echo.
echo  Starting St. Albert Library Server...
echo  Open your browser at: http://localhost:3000
echo.
echo  [Close this window to stop the server]
echo.
node server.js
pause
