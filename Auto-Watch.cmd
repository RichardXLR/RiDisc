@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === RiDisc — Auto-Watch (Atualiza Site e EXE automaticamente ao salvar) ===
node scripts\ridisc-ops.mjs watch %*
pause
