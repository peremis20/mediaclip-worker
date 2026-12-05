@echo off
title MediaClip Worker
cd /d "%~dp0.."
set "PATH=%CD%\tools\node;%CD%\tools\ffmpeg;%CD%\tools;%PATH%"
set "MEDIACLIP_SETTINGS=%CD%\settings.env"
rem Faster on home internet: 720p downloads, kept on this PC instead of uploaded.
if not defined YTDLP_MAX_HEIGHT set "YTDLP_MAX_HEIGHT=720"
if not defined SOURCE_CACHE_DIR set "SOURCE_CACHE_DIR=%CD%\cache"
echo Updating yt-dlp (YouTube changes often)...
yt-dlp.exe -U >nul 2>&1
:run
node src\worker.mjs --loop
echo.
echo The worker stopped. Restarting in 30 seconds. Close this window to quit.
timeout /t 30 >nul
goto run
