@echo off
echo Stopping Kupi.mk Development Servers...
echo.

echo Stopping Node.js processes...
taskkill /f /im node.exe 2>nul
if %errorlevel% equ 0 (
    echo Successfully stopped Node.js processes
) else (
    echo No Node.js processes were running
)

echo.
echo Stopping npm processes...
taskkill /f /im npm.cmd 2>nul

echo.
echo All servers have been stopped.
echo.
pause
