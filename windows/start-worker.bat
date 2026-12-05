@echo off
title MediaClip Worker
cd /d "%~dp0.."
echo Updating yt-dlp (YouTube changes often)...
winget upgrade --id yt-dlp.yt-dlp -e --silent --accept-package-agreements --accept-source-agreements >nul 2>&1
:run
node --env-file=settings.env src\worker.mjs --loop
echo.
echo The worker stopped. Restarting in 30 seconds. Close this window to quit.
timeout /t 30 >nul
goto run
