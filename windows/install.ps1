# MediaClip worker setup for Windows. Needs no admin rights and no winget.
# Run in PowerShell:  irm https://raw.githubusercontent.com/peremis20/mediaclip-worker/main/windows/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # makes downloads much faster in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Dir = Join-Path $env:USERPROFILE 'MediaClipWorker'
$Tools = Join-Path $Dir 'tools'
Write-Host ''
Write-Host 'MediaClip worker setup' -ForegroundColor Magenta
Write-Host "It will be installed in $Dir"
Write-Host ''
New-Item -ItemType Directory -Force $Tools | Out-Null

function Get-Zip($url, $name) {
  $zip = Join-Path $env:TEMP "$name.zip"
  $out = Join-Path $env:TEMP "$name-unzipped"
  Invoke-WebRequest $url -OutFile $zip -UseBasicParsing
  if (Test-Path $out) { Remove-Item $out -Recurse -Force }
  Expand-Archive $zip $out -Force
  Remove-Item $zip -Force
  return $out
}

# Node.js: use the one already on this PC, otherwise a private copy inside the worker folder.
$nodeDir = Join-Path $Tools 'node'
if (-not (Get-Command node -ErrorAction SilentlyContinue) -and -not (Test-Path (Join-Path $nodeDir 'node.exe'))) {
  Write-Host 'Downloading Node.js...'
  $v = (Invoke-RestMethod 'https://nodejs.org/dist/index.json' -UseBasicParsing | Where-Object { $_.lts } | Select-Object -First 1).version
  $u = Get-Zip "https://nodejs.org/dist/$v/node-$v-win-x64.zip" 'node'
  if (Test-Path $nodeDir) { Remove-Item $nodeDir -Recurse -Force }
  Move-Item (Get-ChildItem $u | Select-Object -First 1).FullName $nodeDir
  Remove-Item $u -Recurse -Force
} else { Write-Host 'Node.js is ready' }

# FFmpeg
$ffDir = Join-Path $Tools 'ffmpeg'
if (-not (Test-Path (Join-Path $ffDir 'ffmpeg.exe'))) {
  Write-Host 'Downloading FFmpeg (about 100 MB, give it a minute)...'
  $u = Get-Zip 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' 'ffmpeg'
  New-Item -ItemType Directory -Force $ffDir | Out-Null
  Copy-Item (Join-Path (Get-ChildItem $u | Select-Object -First 1).FullName 'bin\*') $ffDir -Force
  Remove-Item $u -Recurse -Force
} else { Write-Host 'FFmpeg is ready' }

# yt-dlp (single file, updates itself each time the worker starts)
Write-Host 'Downloading yt-dlp...'
Invoke-WebRequest 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile (Join-Path $Tools 'yt-dlp.exe') -UseBasicParsing

Write-Host 'Downloading the MediaClip worker...'
$u = Get-Zip 'https://github.com/peremis20/mediaclip-worker/archive/refs/heads/main.zip' 'mediaclip-worker'
Copy-Item (Join-Path (Get-ChildItem $u | Select-Object -First 1).FullName '*') $Dir -Recurse -Force
Remove-Item $u -Recurse -Force

$env:Path = "$nodeDir;$ffDir;$Tools;$env:Path"
Write-Host 'Installing packages...'
Push-Location $Dir
& npm.cmd install --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Pop-Location; throw 'npm install failed' }
Pop-Location

$settings = Join-Path $Dir 'settings.env'
if (-not (Test-Path $settings)) {
  Copy-Item (Join-Path $Dir 'windows\settings.example.env') $settings
}

$desktop = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $desktop 'MediaClip Worker.lnk'))
$lnk.TargetPath = Join-Path $Dir 'windows\start-worker.bat'
$lnk.WorkingDirectory = $Dir
$lnk.Save()

Write-Host ''
Write-Host 'Done!' -ForegroundColor Green
Write-Host 'Next: paste your keys in the settings file that is opening now, save it, then double click "MediaClip Worker" on your desktop.'
Start-Process notepad.exe $settings
