@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0BUILD_PORTABLE_PACKAGE.ps1"
if errorlevel 1 (
  echo.
  echo Package build failed.
  pause
  exit /b 1
)
echo.
echo Portable installer package created successfully.
echo Check the outputs folder for the timestamped ZIP and SHA-256 file.
pause
exit /b 0
