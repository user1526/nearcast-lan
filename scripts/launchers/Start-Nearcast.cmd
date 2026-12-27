@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto missing
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 goto missing
node app/host.mjs --lan --local-https --open
if errorlevel 1 pause
exit /b
:missing
echo Nearcast requires Node.js 24 or later.
pause
exit /b 1
