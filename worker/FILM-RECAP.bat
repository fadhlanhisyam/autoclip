@echo off
title AutoClip Film - alur cerita + narasi AI
chcp 65001 >nul
cd /d "%~dp0"
if not exist logs mkdir logs
"%~dp0..\tools\node\node.exe" "%~dp0film.mjs"
echo.
pause
