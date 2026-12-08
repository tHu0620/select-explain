@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON=%USERPROFILE%\.dsh\electron\electron.exe"
if not exist "%ELECTRON%" (
  echo [ERROR] electron.exe not found: %ELECTRON%
  echo Make sure DeepSeek Harness desktop app is installed and has run once.
  pause
  exit /b 1
)
pushd "%~dp0"
start "" "%ELECTRON%" "%~dp0."
popd
exit /b 0
