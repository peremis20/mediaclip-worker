# MediaClip worker setup for Windows.
# Run in PowerShell:  irm https://raw.githubusercontent.com/peremis20/mediaclip-worker/main/windows/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$Home2 = Join-Path $env:USERPROFILE 'MediaClipWorker'
Write-Host ''
Write-Host 'MediaClip worker setup' -ForegroundColor Magenta
Write-Host "It will be installed in $Home2"
Write-Host ''

if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
  Write-Host 'winget is missing. Install "App Installer" from the Microsoft Store, then run this again.' -ForegroundColor Red
  return
}

function Install-Tool($id, $name) {
  Write-Host "Checking $name..."
  winget list --id $id -e --accept-source-agreements *> $null
  if ($LASTEXITCODE -eq 0) {
    winget upgrade --id $id -e --silent --accept-package-agreements --accept-source-agreements *> $null
  } else {
    winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements
  }
}
Install-Tool 'OpenJS.NodeJS.LTS' 'Node.js'
Install-Tool 'Gyan.FFmpeg' 'FFmpeg'
Install-Tool 'yt-dlp.yt-dlp' 'yt-dlp'

# Pick up the new tools without opening a new window.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

Write-Host 'Downloading the MediaClip worker...'
$zip = Join-Path $env:TEMP 'mediaclip-worker.zip'
$tmp = Join-Path $env:TEMP 'mediaclip-worker-src'
Invoke-WebRequest 'https://github.com/peremis20/mediaclip-worker/archive/refs/heads/main.zip' -OutFile $zip
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip $tmp -Force
$src = Get-ChildItem $tmp | Select-Object -First 1
New-Item -ItemType Directory -Force $Home2 | Out-Null
# Keep settings.env if it already exists, replace everything else.
Copy-Item (Join-Path $src.FullName '*') $Home2 -Recurse -Force
Remove-Item $zip, $tmp -Recurse -Force

Push-Location $Home2
Write-Host 'Installing packages...'
npm install --omit=dev --no-audit --no-fund
Pop-Location

$settings = Join-Path $Home2 'settings.env'
if (-not (Test-Path $settings)) {
  Copy-Item (Join-Path $Home2 'windows\settings.example.env') $settings
}

# Desktop shortcut to start the worker.
$desktop = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $desktop 'MediaClip Worker.lnk'))
$lnk.TargetPath = Join-Path $Home2 'windows\start-worker.bat'
$lnk.WorkingDirectory = $Home2
$lnk.Save()

Write-Host ''
Write-Host 'Done!' -ForegroundColor Green
Write-Host 'Next: fill in your keys in the settings file that is opening now, save it, then double click "MediaClip Worker" on your desktop.'
Start-Process notepad.exe $settings
