$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class StudyWinMicDaemon {
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern int mciSendString(string command, StringBuilder buffer, int bufferSize, IntPtr hwndCallback);
    public static int Run(string cmd) { return mciSendString(cmd, null, 0, IntPtr.Zero); }
}
"@

Write-Output "DAEMON_READY"
[Console]::Out.Flush()

$alias = $null
$outWav = $null

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq "EXIT") { break }

  if ($line.StartsWith("START ")) {
    if ($alias) {
      [StudyWinMicDaemon]::Run("stop $alias") | Out-Null
      [StudyWinMicDaemon]::Run("close $alias") | Out-Null
      $alias = $null
    }
    $outWav = $line.Substring(6).Trim()
    $alias = "sm" + [Guid]::NewGuid().ToString("N").Substring(0, 8)
    $rOpen = [StudyWinMicDaemon]::Run("open new type waveaudio alias $alias")
    if ($rOpen -ne 0) {
      $alias = $null
      Write-Output ("ERR:open=" + $rOpen)
      [Console]::Out.Flush()
      continue
    }
    # Prefer clear 16kHz 16-bit mono; if headset driver rejects it, seamlessly keep Windows default
    [StudyWinMicDaemon]::Run("set $alias time format ms bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2") | Out-Null
    $rRec = [StudyWinMicDaemon]::Run("record $alias")
    if ($rRec -ne 0) {
      [StudyWinMicDaemon]::Run("close $alias") | Out-Null
      $alias = $null
      Write-Output ("ERR:record=" + $rRec)
      [Console]::Out.Flush()
      continue
    }
    Write-Output "REC_STARTED"
    [Console]::Out.Flush()
    continue
  }

  if ($line -eq "STOP") {
    if (-not $alias) {
      Write-Output "ERR:not_recording"
      [Console]::Out.Flush()
      continue
    }
    [StudyWinMicDaemon]::Run("stop $alias") | Out-Null
    $rSave = [StudyWinMicDaemon]::Run("save $alias `"$outWav`"")
    [StudyWinMicDaemon]::Run("close $alias") | Out-Null
    $alias = $null
    if ($rSave -ne 0) {
      Write-Output ("ERR:save=" + $rSave)
    } else {
      $size = if (Test-Path $outWav) { (Get-Item $outWav).Length } else { 0 }
      Write-Output ("SAVED:" + $size)
    }
    [Console]::Out.Flush()
    continue
  }

  if ($line -eq "CANCEL") {
    if ($alias) {
      [StudyWinMicDaemon]::Run("stop $alias") | Out-Null
      [StudyWinMicDaemon]::Run("close $alias") | Out-Null
      $alias = $null
    }
    Write-Output "CANCELLED"
    [Console]::Out.Flush()
    continue
  }
}

if ($alias) {
  [StudyWinMicDaemon]::Run("stop $alias") | Out-Null
  [StudyWinMicDaemon]::Run("close $alias") | Out-Null
}