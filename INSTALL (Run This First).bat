@echo off
setlocal enabledelayedexpansion
title St. Albert Library — INSTALLER
color 0E
cls

echo.
echo  ============================================================
echo    NDHSCCI St. Albert Library System -- INSTALLER
echo    Run this ONE TIME before using the system.
echo  ============================================================
echo.

cd /d "%~dp0"

:: ── Check for Administrator rights ───────────────────────────────
net session >nul 2>&1
if %errorlevel% NEQ 0 (
    color 0C
    echo  [ERROR] This installer must be run as Administrator.
    echo.
    echo  Right-click the installer and choose:
    echo  "Run as administrator"
    echo.
    pause
    exit /b 1
)
echo  [OK] Running as Administrator.
echo.

:: ── Check for internet ────────────────────────────────────────────
ping -n 1 8.8.8.8 >nul 2>&1
if !errorlevel! NEQ 0 (
    ping -n 1 google.com >nul 2>&1
    if !errorlevel! NEQ 0 (
        color 0C
        echo  [ERROR] No internet connection detected.
        echo  Please connect to the internet and run this installer again.
        echo.
        pause
        exit /b 1
    )
)
echo  [OK] Internet connection detected.
echo.

:: ── Check if Node.js is already installed ─────────────────────────
node --version >nul 2>&1
if !errorlevel! EQU 0 (
    for /f "tokens=*" %%v in ('node --version 2^>nul') do set NODE_VER=%%v
    echo  [OK] Node.js already installed: !NODE_VER!
    goto :INSTALL_DEPS
)

:: ── Download Node.js MSI ──────────────────────────────────────────
echo  [STEP 1] Downloading Node.js installer...
echo           (This is about 30MB -- please wait)
echo.

set NODE_MSI=%TEMP%\node-installer.msi
set NODE_URL=https://nodejs.org/dist/v20.11.1/node-v20.11.1-x64.msi

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; (New-Object System.Net.WebClient).DownloadFile('%NODE_URL%','%NODE_MSI%')" 2>nul

if not exist "%NODE_MSI%" (
    echo  Trying alternate download method...
    bitsadmin /transfer NodeDL /priority high "%NODE_URL%" "%NODE_MSI%" >nul 2>&1
)

if not exist "%NODE_MSI%" (
    color 0C
    echo  [ERROR] Download failed. Please install Node.js manually from:
    echo          https://nodejs.org
    echo.
    pause
    exit /b 1
)

echo  [OK] Download complete.
echo.

:: ── Install Node.js silently ──────────────────────────────────────
echo  [STEP 2] Installing Node.js (this will take ~1 minute)...
echo.

msiexec /i "%NODE_MSI%" /qn /norestart ADDLOCAL=ALL
:: Wait for msiexec to fully finish before continuing
:WAIT_NODE
timeout /t 2 /nobreak >nul
node --version >nul 2>&1
if !errorlevel! NEQ 0 (
    :: Try refreshing PATH from registry before giving up
    for /f "tokens=2*" %%A in ('reg query "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment" /v Path 2^>nul') do set "PATH=%%B;!PATH!"
    for /f "tokens=2*" %%A in ('reg query "HKCU\Environment" /v Path 2^>nul') do set "PATH=%%B;!PATH!"
    node --version >nul 2>&1
)

del "%NODE_MSI%" >nul 2>&1

:: Manual fallback PATH
if !errorlevel! NEQ 0 (
    if exist "C:\Program Files\nodejs\node.exe"       set "PATH=C:\Program Files\nodejs;!PATH!"
    if exist "C:\Program Files (x86)\nodejs\node.exe" set "PATH=C:\Program Files (x86)\nodejs;!PATH!"
)

node --version >nul 2>&1
if !errorlevel! NEQ 0 (
    color 0C
    echo  [ERROR] Node.js installation failed or PATH was not updated.
    echo.
    echo  Please RESTART this computer, then run INSTALL.bat again.
    echo  If the problem persists, install Node.js manually: https://nodejs.org
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node --version 2^>nul') do set NODE_VER=%%v
echo  [OK] Node.js installed: !NODE_VER!
echo.

:INSTALL_DEPS
:: ── Install npm packages ──────────────────────────────────────────
echo  [STEP 3] Installing server packages...
echo.

:: Check all required packages, not just express
set NEED_INSTALL=0
if not exist "node_modules\express\package.json"        set NEED_INSTALL=1
if not exist "node_modules\cors\package.json"           set NEED_INSTALL=1
if not exist "node_modules\better-sqlite3\package.json" set NEED_INSTALL=1
if not exist "node_modules\bcryptjs\package.json"       set NEED_INSTALL=1

if "!NEED_INSTALL!"=="0" (
    echo  [OK] All packages already installed. Skipping.
) else (
    echo  Installing packages (express, cors, better-sqlite3, bcryptjs)...
    call npm install --loglevel=warn
    if !errorlevel! NEQ 0 (
        color 0C
        echo  [ERROR] npm install failed.
        echo  Check your internet connection and try again.
        echo.
        pause
        exit /b 1
    )
    echo  [OK] Packages installed successfully.
)
echo.

:: ── Open Windows Firewall for port 3000 ──────────────────────────
echo  [STEP 4] Configuring Windows Firewall for port 3000...
echo           (Allows other computers on the same network to connect)
echo.

netsh advfirewall firewall show rule name="St. Albert Library Port 3000" >nul 2>&1
if !errorlevel! NEQ 0 (
    netsh advfirewall firewall add rule ^
        name="St. Albert Library Port 3000" ^
        dir=in ^
        action=allow ^
        protocol=TCP ^
        localport=3000 ^
        description="St. Albert Library System - allows LAN access" >nul 2>&1
    if !errorlevel! EQU 0 (
        echo  [OK] Firewall rule added. Other devices can now connect.
    ) else (
        echo  [WARN] Could not add firewall rule automatically.
        echo         If other computers cannot connect, manually allow port 3000
        echo         in Windows Defender Firewall ^(inbound rule, TCP^).
    )
) else (
    echo  [OK] Firewall rule already exists.
)
echo.

:: ── Create required data folders and default db ───────────────────
echo  [STEP 5] Creating data folders...
echo.

if not exist "data"           mkdir "data"
if not exist "data\photos"    mkdir "data\photos"
if not exist "public"         mkdir "public"

:: Only create a blank db.json if it does not already exist
:: (avoids wiping existing student data on re-install)
if not exist "data\db.json" (
    echo {"students":[],"archived":[],"activity":[],"claimed":[],"settings":{}} > "data\db.json"
    echo  [OK] Default database created.
) else (
    echo  [OK] Existing database found -- data preserved.
)
echo.

:: ── Copy index.html to public folder if not already there ─────────
if exist "index.html" (
    if not exist "public\index.html" (
        copy "index.html" "public\index.html" >nul 2>&1
        echo  [OK] index.html copied to public folder.
        echo.
    )
)

color 0A
echo  ============================================================
echo    INSTALLATION COMPLETE!
echo.
echo    You can now close this window and double-click:
echo    "START Library System.vbs"
echo    to launch the system anytime.
echo.
echo    OTHER COMPUTERS on the same WiFi/network can access
echo    the system -- the URL will be shown when you start it.
echo  ============================================================
echo.
pause
endlocal
