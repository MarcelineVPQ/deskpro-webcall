@echo off
rem deskpro-webcall signaling relay. Double-click to start; leave the window open during calls.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
node server.js %*
pause
