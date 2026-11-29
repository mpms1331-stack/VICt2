@echo off
setlocal EnableExtensions DisableDelayedExpansion
title VIctory LITE - 10 GB RAM profile

rem ===========================================================================
rem  Profil "10 Go de RAM" - etape S1 du plan docs/PLAN-RAM-10GB.md
rem
rem  Ce fichier ne recompile rien : les variables ci-dessous sont deja lues
rem  par victory.exe (v5.3+). Chaque valeur peut etre surchargee avant de
rem  lancer ce script, par exemple :  set VICTORY_WINDOW_KB=512
rem
rem  Puis :  Play-10GB-RAM.cmd
rem  Ou :    Play-10GB-RAM.cmd   (le chemin du jeu est detecte ci-dessous)
rem ===========================================================================

rem --- Dossier du jeu (surchargez VICTORY_GAME_DIR pour un autre dump)
if not defined VICTORY_GAME_DIR if exist "D:\GTA\GTA6.Xbox.v1.0.2.1-CYBERLEEK\game_scarlett_master.exe" set "VICTORY_GAME_DIR=D:\GTA\GTA6.Xbox.v1.0.2.1-CYBERLEEK"
if not defined VICTORY_GAME_DIR for /d %%D in ("D:\GTA\GTA6.Xbox*") do if exist "%%~fD\game_scarlett_master.exe" set "VICTORY_GAME_DIR=%%~fD"

rem --- Le plus gros poste : fenetres de memoire du titre
rem     256 Ko au lieu de 512 Ko, queues alignees, eviction plus tot.
if not defined VICTORY_WINDOW_KB set "VICTORY_WINDOW_KB=256"
if not defined VICTORY_WINDOW_TAILS set "VICTORY_WINDOW_TAILS=1"
if not defined VICTORY_WINDOW_IDLE_MS set "VICTORY_WINDOW_IDLE_MS=1500"
if not defined VICTORY_KEEP_FREED set "VICTORY_KEEP_FREED=0"
if not defined VICTORY_BURY_LAG set "VICTORY_BURY_LAG=4"

rem --- Staging et pools d'upload
if not defined VICTORY_TEXTURE_STAGE_MB set "VICTORY_TEXTURE_STAGE_MB=96"
if not defined VICTORY_STAGING_SPARES set "VICTORY_STAGING_SPARES=1"
if not defined VICTORY_POOL_IDLE_BLOCKS set "VICTORY_POOL_IDLE_BLOCKS=2"
if not defined VICTORY_RIPE_BLOCKS set "VICTORY_RIPE_BLOCKS=0"
if not defined VICTORY_POOL_BLOCK_MB set "VICTORY_POOL_BLOCK_MB=8"
if not defined VICTORY_SEND_SPARE_MB set "VICTORY_SEND_SPARE_MB=16"

rem --- Caches (snapshots, copies exactes, librairie de pipelines)
if not defined VICTORY_SNAPSHOT_POOL_MB set "VICTORY_SNAPSHOT_POOL_MB=64"
if not defined VICTORY_SCRATCH_SPARE_MB set "VICTORY_SCRATCH_SPARE_MB=16"
if not defined VICTORY_EXACT_TRIM set "VICTORY_EXACT_TRIM=1"
if not defined VICTORY_DSTORAGE_RAM_ACCOUNTING set "VICTORY_DSTORAGE_RAM_ACCOUNTING=1"
if not defined VICTORY_LIBRARY_IDLE_MS set "VICTORY_LIBRARY_IDLE_MS=5000"

rem --- Decommentez ces trois lignes pour un run d'analyse (log + panneau F3)
rem set "VICTORY_LOG=info"
rem set "VICTORY_VRAM_STATS=1"
rem set "VICTORY_PANEL=1"

rem --- Verification du runtime D3D12 (Windows 10 22H2 en a besoin a cote de l'exe)
set "runner=%~dp0target\release\victory.exe"
set "runner_dir=%~dp0target\release"
if not exist "%runner%" (
  set "runner=%~dp0victory.exe"
  set "runner_dir=%~dp0"
)
if exist "%runner%" if not exist "%runner_dir%\D3D12\D3D12Core.dll" (
  echo [VIctory LITE] Avertissement : "%runner_dir%\D3D12\D3D12Core.dll" est absent.
  echo [VIctory LITE] Sur Windows 10 22H2, copiez-le depuis le paquet NuGet Microsoft.Direct3D.D3D12 1.620.2
  echo [VIctory LITE] vers "%runner_dir%\D3D12\" sinon le jeu peut s'arreter avec 0x80070057.
)

echo [VIctory LITE] Profil 10 Go de RAM (S1) - experimental.
echo [VIctory LITE] Mesurez avant/apres : F3 + VICTORY_VRAM_STATS=1.
if defined VICTORY_GAME_DIR echo [VIctory LITE] Dossier du jeu : "%VICTORY_GAME_DIR%"
echo.

rem Le launcher 4 Go teste fait le reste : il ne remplace aucune variable deja
rem definie ci-dessus, il verifie le dump, trouve victory.exe et le lance.
call "%~dp0Play-4GB-VRAM.cmd" %*
exit /b %errorlevel%
