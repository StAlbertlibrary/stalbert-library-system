@echo off
setlocal enabledelayedexpansion
title St. Albert Library — Auto-Start Setup
color 0E
cls

echo.
echo  ============================================================
echo    NDHSCCI St. Albert Library System
echo    Auto-Start Setup — runs server automatically at boot
echo  ============================================================
echo.

cd /d "%~dp0"

:: ── Check admin rights ────────────────────────────────────────────
net session >nul 2>&1
if %errorlevel% NEQ 0 (
    color 0C
    echo  [ERROR] This script must be run as Administrator.
    echo.
    echo  Right-click "SETUP_AUTOSTART (Run Once).bat"
    echo  and choose "Run as administrator".
    echo.
    pause
    exit /b 1
)
echo  [OK] Running as Administrator.
echo.

:: ── Paths ─────────────────────────────────────────────────────────
set "SCRIPT_DIR=%~dp0"
:: Remove trailing backslash
if "!SCRIPT_DIR:~-1!"=="\" set "SCRIPT_DIR=!SCRIPT_DIR:~0,-1!"

set "SERVER_JS=!SCRIPT_DIR!\server.js"
set "VBS_FILE=!SCRIPT_DIR!\START Library System.vbs"
set "TASK_NAME=StAlbertLibraryServer"

:: ── Verify server.js exists ───────────────────────────────────────
if not exist "!SERVER_JS!" (
    color 0C
    echo  [ERROR] server.js not found in this folder:
    echo  !SCRIPT_DIR!
    echo.
    echo  Make sure this .bat file is in the same folder as server.js.
    echo.
    pause
    exit /b 1
)

:: ── Find node.exe ────────────────────────────────────────────────
set "NODE_EXE="
for /f "tokens=*" %%p in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%p"
)

if not defined NODE_EXE (
    if exist "C:\Program Files\nodejs\node.exe"       set "NODE_EXE=C:\Program Files\nodejs\node.exe"
    if exist "C:\Program Files (x86)\nodejs\node.exe" set "NODE_EXE=C:\Program Files (x86)\nodejs\node.exe"
)

if not defined NODE_EXE (
    color 0C
    echo  [ERROR] Node.js not found. Please run INSTALL.bat first.
    echo.
    pause
    exit /b 1
)
echo  [OK] Node.js found: !NODE_EXE!
echo.

:: ── Create the hidden VBS launcher (no console window on boot) ───
echo  [STEP 1] Creating silent launcher script...
echo.

(
echo Set oShell = CreateObject^("WScript.Shell"^)
echo Set oFSO   = CreateObject^("Scripting.FileSystemObject"^)
echo.
echo scriptDir  = oFSO.GetParentFolderName^(WScript.ScriptFullName^)
echo serverFile = scriptDir ^& "\server.js"
echo nodeExe    = "!NODE_EXE!"
echo logFile    = scriptDir ^& "\library-server.log"
echo.
echo ' Kill any previous instance on port 3000
echo oShell.Run "cmd /c for /f ""tokens=5"" %p in ('netstat -aon ^| findstr :3000') do taskkill /F /PID %p >nul 2>&1", 0, True
echo.
echo ' Start the server silently ^(window hidden^)
echo cmd = Chr^(34^) ^& nodeExe ^& Chr^(34^) ^& " " ^& Chr^(34^) ^& serverFile ^& Chr^(34^)
echo oShell.CurrentDirectory = scriptDir
echo oShell.Run cmd, 0, False
) > "!VBS_FILE!"

echo  [OK] Launcher created: START Library System.vbs
echo.

:: ── Remove old task if it exists ─────────────────────────────────
schtasks /query /tn "!TASK_NAME!" >nul 2>&1
if %errorlevel% EQU 0 (
    schtasks /delete /tn "!TASK_NAME!" /f >nul 2>&1
    echo  [OK] Removed old scheduled task.
)

:: ── Register Task Scheduler entry ────────────────────────────────
echo  [STEP 2] Registering auto-start task in Task Scheduler...
echo.

:: Use SYSTEM account so it starts even before any user logs in
schtasks /create ^
  /tn "!TASK_NAME!" ^
  /tr "wscript.exe \"!VBS_FILE!\"" ^
  /sc ONSTART ^
  /ru SYSTEM ^
  /rl HIGHEST ^
  /delay 0000:20 ^
  /f >nul 2>&1

if %errorlevel% NEQ 0 (
    color 0C
    echo  [ERROR] Failed to create scheduled task.
    echo  Make sure you are running this as Administrator.
    echo.
    pause
    exit /b 1
)

echo  [OK] Task created: "!TASK_NAME!"
echo       Server will now start automatically 20 seconds after boot.
echo.

:: ── Also create a manual START shortcut ───────────────────────────
echo  [STEP 3] Creating manual START / STOP shortcuts...

set "START_BAT=!SCRIPT_DIR!\START Library System.bat"
set "STOP_BAT=!SCRIPT_DIR!\STOP Library System.bat"

:: START shortcut
(
echo @echo off
echo title St. Albert Library — Server
echo cd /d "%~dp0"
echo echo.
echo echo  Starting St. Albert Library Server...
echo echo  Open your browser at: http://localhost:3000
echo echo.
echo echo  [Close this window to stop the server]
echo echo.
echo node server.js
echo pause
) > "!START_BAT!"

:: STOP shortcut
(
echo @echo off
echo title St. Albert Library — Stop Server
echo echo.
echo echo  Stopping St. Albert Library Server...
echo for /f "tokens=5" %%p in ^('netstat -aon ^| findstr :3000 2^>nul'^) do ^(
echo     taskkill /F /PID %%p ^>nul 2^>^&1
echo ^)
echo echo  [OK] Server stopped.
echo echo.
echo pause
) > "!STOP_BAT!"

echo  [OK] START Library System.bat — manual start with visible console
echo  [OK] STOP Library System.bat  — force-stop the server
echo.

:: ── Run the task immediately so server starts now ─────────────────
echo  [STEP 4] Starting the server now...
schtasks /run /tn "!TASK_NAME!" >nul 2>&1
timeout /t 3 /nobreak >nul
echo  [OK] Server started. Open: http://localhost:3000
echo.

:: ── Done ──────────────────────────────────────────────────────────
color 0A
echo  ============================================================
echo    SETUP COMPLETE!
echo.
echo    The server will now start automatically every time
echo    this PC boots — no action needed.
echo.
echo    Files created in this folder:
echo      START Library System.bat  — manual launch (with console)
echo      STOP Library System.bat   — stop the server
echo      START Library System.vbs  — used by auto-start (silent)
echo.
echo    To REMOVE auto-start later, run:
echo      schtasks /delete /tn "StAlbertLibraryServer" /f
echo  ============================================================
echo.
pause
