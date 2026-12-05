@echo off
title AutoClip Film - tes suara narator
chcp 65001 >nul
cd /d "%~dp0"
"%~dp0..\tools\node\node.exe" "%~dp0film.mjs" --tes-suara
echo.
pause
