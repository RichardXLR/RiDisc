@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === RiDisc — Gerar Executavel Windows (.exe + Instalador NSIS rapido) ===
node scripts\ridisc-ops.mjs exe --open %*
echo.
pause
