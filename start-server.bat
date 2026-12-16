@echo off
chcp 65001 >nul
cd /d "C:\Users\legen\Desktop\Cadence"

title Cadence MVP - Server

where node >nul 2>nul
if errorlevel 1 (
    echo [ERREUR] Node.js n'est pas installe ou pas dans le PATH.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [INFO] Installation des dependances...
    call npm install
    if errorlevel 1 (
        echo [ERREUR] Echec de npm install.
        pause
        exit /b 1
    )
)

if not exist "config.json" (
    echo [ATTENTION] config.json est introuvable dans %cd%.
)

echo [OK] Demarrage de Cadence MVP...
node server.js

echo.
echo [INFO] Le serveur s'est arrete.
pause