@echo off
chcp 65001 >nul
title Handwriting Lab
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js on this computer was not found.
  echo Install it once from https://nodejs.org  then run this file again.
  echo.
  pause
  exit /b 1
)
node server.cjs
if errorlevel 1 pause
