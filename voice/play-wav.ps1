param([Parameter(Mandatory=$true)][string]$WavPath)
if (-not (Test-Path $WavPath)) { exit 1 }
$p = New-Object System.Media.SoundPlayer $WavPath
$p.PlaySync()