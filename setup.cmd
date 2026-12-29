@echo off
setlocal
cd /d "%~dp0"
node -e "if(Number(process.versions.node.split('.')[0])<22)process.exit(1)"
if errorlevel 1 goto runtime
if exist node_modules goto test
call npm.cmd ci --include=dev --prefer-offline --ignore-scripts --no-audit --no-fund
if errorlevel 1 goto failed
:test
call npm.cmd test
if errorlevel 1 goto failed
node scripts/lab.mjs example
if errorlevel 1 goto failed
echo Verification Lab is ready. Open README.md.
if /i not "%~1"=="--quiet" pause
exit /b 0
:runtime
echo Install Node.js 22 or newer with npm first.
:failed
echo Setup or verification failed. See the messages above.
if /i not "%~1"=="--quiet" pause
exit /b 1
