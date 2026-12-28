@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === RiDisc — Publicar Site Web + Gerar .EXE e Instalador NSIS ===
node scripts\ridisc-ops.mjs all --open %*
echo.
pause
