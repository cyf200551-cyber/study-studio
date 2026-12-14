$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class StudyWaveOutPlayer {
    private const int WAVE_MAPPER = -1;
    private const uint WHDR_DONE = 0x00000001;

    [StructLayout(LayoutKind.Sequential)]
    public struct WAVEFORMATEX {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WAVEHDR {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    [DllImport("winmm.dll")]
    private static extern int waveOutOpen(out IntPtr phwo, int uDeviceID, ref WAVEFORMATEX pwfx, IntPtr dwCallback, IntPtr dwInstance, int fdwOpen);
    [DllImport("winmm.dll")]
    private static extern int waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveOutWrite(IntPtr hwo, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveOutReset(IntPtr hwo);
    [DllImport("winmm.dll")]
    private static extern int waveOutClose(IntPtr hwo);

    private class PendingBuf {
        public IntPtr HdrPtr;
        public IntPtr DataPtr;
    }

    private IntPtr _hWaveOut = IntPtr.Zero;
    private uint _sampleRate = 24000;
    private readonly List<PendingBuf> _pending = new List<PendingBuf>();

    private void ReapDone() {
        if (_hWaveOut == IntPtr.Zero || _pending.Count == 0) return;
        int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
        for (int i = _pending.Count - 1; i >= 0; i--) {
            var pb = _pending[i];
            WAVEHDR h = (WAVEHDR)Marshal.PtrToStructure(pb.HdrPtr, typeof(WAVEHDR));
            if ((h.dwFlags & WHDR_DONE) != 0) {
                try { waveOutUnprepareHeader(_hWaveOut, pb.HdrPtr, hdrSize); } catch {}
                Marshal.FreeHGlobal(pb.HdrPtr);
                Marshal.FreeHGlobal(pb.DataPtr);
                _pending.RemoveAt(i);
            }
        }
    }

    public string Begin(uint sampleRate) {
        Stop();
        if (_hWaveOut != IntPtr.Zero && _sampleRate != sampleRate) {
            try { waveOutClose(_hWaveOut); } catch {}
            _hWaveOut = IntPtr.Zero;
        }
        if (_hWaveOut == IntPtr.Zero) {
            _sampleRate = sampleRate;
            WAVEFORMATEX fmt = new WAVEFORMATEX {
                wFormatTag = 1,
                nChannels = 1,
                nSamplesPerSec = sampleRate,
                nAvgBytesPerSec = sampleRate * 2,
                nBlockAlign = 2,
                wBitsPerSample = 16,
                cbSize = 0
            };
            int r = waveOutOpen(out _hWaveOut, WAVE_MAPPER, ref fmt, IntPtr.Zero, IntPtr.Zero, 0);
            if (r != 0) {
                _hWaveOut = IntPtr.Zero;
                return "ERR:waveOutOpen=" + r;
            }
        }
        return "PLAY_READY";
    }

    public string WriteChunk(string b64) {
        if (_hWaveOut == IntPtr.Zero) {
            string r = Begin(24000);
            if (!r.StartsWith("PLAY_READY")) return r;
        }
        ReapDone();
        byte[] pcm = Convert.FromBase64String(b64);
        if (pcm.Length == 0) return "OK";

        IntPtr dataPtr = Marshal.AllocHGlobal(pcm.Length);
        Marshal.Copy(pcm, 0, dataPtr, pcm.Length);
        int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
        WAVEHDR hdr = new WAVEHDR {
            lpData = dataPtr,
            dwBufferLength = (uint)pcm.Length,
            dwFlags = 0
        };
        IntPtr hdrPtr = Marshal.AllocHGlobal(hdrSize);
        Marshal.StructureToPtr(hdr, hdrPtr, false);

        int rp = waveOutPrepareHeader(_hWaveOut, hdrPtr, hdrSize);
        if (rp != 0) {
            Marshal.FreeHGlobal(hdrPtr);
            Marshal.FreeHGlobal(dataPtr);
            return "ERR:prepare=" + rp;
        }
        int rw = waveOutWrite(_hWaveOut, hdrPtr, hdrSize);
        if (rw != 0) {
            try { waveOutUnprepareHeader(_hWaveOut, hdrPtr, hdrSize); } catch {}
            Marshal.FreeHGlobal(hdrPtr);
            Marshal.FreeHGlobal(dataPtr);
            return "ERR:write=" + rw;
        }
        _pending.Add(new PendingBuf { HdrPtr = hdrPtr, DataPtr = dataPtr });
        return "OK";
    }

    public int PendingCount() {
        ReapDone();
        return _pending.Count;
    }

    public string Stop() {
        if (_hWaveOut != IntPtr.Zero) {
            try { waveOutReset(_hWaveOut); } catch {}
            int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
            foreach (var pb in _pending) {
                try { waveOutUnprepareHeader(_hWaveOut, pb.HdrPtr, hdrSize); } catch {}
                Marshal.FreeHGlobal(pb.HdrPtr);
                Marshal.FreeHGlobal(pb.DataPtr);
            }
            _pending.Clear();
        }
        return "PLAY_STOPPED";
    }

    public void Shutdown() {
        Stop();
        if (_hWaveOut != IntPtr.Zero) {
            try { waveOutClose(_hWaveOut); } catch {}
            _hWaveOut = IntPtr.Zero;
        }
    }
}
"@

$player = New-Object StudyWaveOutPlayer
Write-Output "PLAYER_READY"
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq "EXIT") {
    $player.Shutdown()
    break
  }
  if ($line.StartsWith("BEGIN")) {
    $parts = $line.Split(' ')
    $sr = if ($parts.Length -gt 1) { [uint32]$parts[1] } else { [uint32]24000 }
    Write-Output ($player.Begin($sr))
    [Console]::Out.Flush()
    continue
  }
  if ($line.StartsWith("CHUNK:")) {
    $r = $player.WriteChunk($line.Substring(6))
    if ($r -ne "OK") {
      Write-Output $r
      [Console]::Out.Flush()
    }
    continue
  }
  if ($line -eq "STATUS") {
    Write-Output ("PENDING:" + $player.PendingCount())
    [Console]::Out.Flush()
    continue
  }
  if ($line -eq "STOP") {
    Write-Output ($player.Stop())
    [Console]::Out.Flush()
    continue
  }
}