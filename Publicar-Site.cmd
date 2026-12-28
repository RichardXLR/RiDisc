@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === RiDisc — Publicar Site Web (https://ridisc.pages.dev) ===
node scripts\ridisc-ops.mjs web %*
echo.
pause
