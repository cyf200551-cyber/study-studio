$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public class StudyWaveInStreamer {
    private const int WAVE_MAPPER = -1;
    private const int CALLBACK_FUNCTION = 0x00030000;
    private const int WIM_DATA = 0x3C0;
    private const int NUM_BUFFERS = 6;
    private const int BUF_BYTES = 3200; // 100ms @ 16kHz 16-bit mono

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

    public delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [DllImport("winmm.dll")]
    private static extern int waveInOpen(out IntPtr phwi, int uDeviceID, ref WAVEFORMATEX pwfx, WaveInProc dwCallback, IntPtr dwInstance, int fdwOpen);
    [DllImport("winmm.dll")]
    private static extern int waveInPrepareHeader(IntPtr hwi, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveInUnprepareHeader(IntPtr hwi, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveInAddBuffer(IntPtr hwi, IntPtr pwh, int cbwh);
    [DllImport("winmm.dll")]
    private static extern int waveInStart(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern int waveInStop(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern int waveInReset(IntPtr hwi);
    [DllImport("winmm.dll")]
    private static extern int waveInClose(IntPtr hwi);

    private readonly object _lock = new object();
    private readonly object _outLock = new object();
    private IntPtr _hWaveIn = IntPtr.Zero;
    private WaveInProc _callback;
    private IntPtr[] _hdrPtrs;
    private IntPtr[] _dataPtrs;
    private FileStream _wavStream;
    private string _wavPath;
    private long _totalDataBytes = 0;
    private volatile bool _recording = false;

    public StudyWaveInStreamer() {
        _callback = new WaveInProc(OnWaveIn);
    }

    private void WriteOut(string line) {
        lock (_outLock) {
            Console.WriteLine(line);
            Console.Out.Flush();
        }
    }

    private static void WriteWavHeader(FileStream fs, uint dataBytes) {
        fs.Seek(0, SeekOrigin.Begin);
        using (var bw = new BinaryWriter(fs, System.Text.Encoding.ASCII, true)) {
            bw.Write(System.Text.Encoding.ASCII.GetBytes("RIFF"));
            bw.Write((uint)(36 + dataBytes));
            bw.Write(System.Text.Encoding.ASCII.GetBytes("WAVE"));
            bw.Write(System.Text.Encoding.ASCII.GetBytes("fmt "));
            bw.Write((uint)16);
            bw.Write((ushort)1);      // PCM
            bw.Write((ushort)1);      // Mono
            bw.Write((uint)16000);    // SampleRate
            bw.Write((uint)32000);    // ByteRate
            bw.Write((ushort)2);      // BlockAlign
            bw.Write((ushort)16);     // BitsPerSample
            bw.Write(System.Text.Encoding.ASCII.GetBytes("data"));
            bw.Write(dataBytes);
            bw.Flush();
        }
    }

    private void OnWaveIn(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
        if (uMsg != WIM_DATA || !_recording) return;
        try {
            WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
            int n = (int)hdr.dwBytesRecorded;
            if (n > 0) {
                byte[] buf = new byte[n];
                Marshal.Copy(hdr.lpData, buf, 0, n);

                // Compute normalized RMS volume level (0..100) for UI live mic meter
                double sumSq = 0;
                int samples = n / 2;
                for (int i = 0; i < samples; i++) {
                    short s = (short)(buf[i * 2] | (buf[i * 2 + 1] << 8));
                    sumSq += (double)s * s;
                }
                double rms = samples > 0 ? Math.Sqrt(sumSq / samples) : 0;
                int level = (int)Math.Min(100, Math.Round((rms / 4500.0) * 100.0));

                lock (_lock) {
                    if (_wavStream != null) {
                        _wavStream.Write(buf, 0, n);
                        _totalDataBytes += n;
                    }
                }
                WriteOut("PCM:" + level + ":" + Convert.ToBase64String(buf));
            }
            if (_recording && _hWaveIn != IntPtr.Zero) {
                waveInAddBuffer(_hWaveIn, dwParam1, Marshal.SizeOf(typeof(WAVEHDR)));
            }
        } catch {
            // Swallow callback errors during teardown
        }
    }

    public string Start(string wavPath) {
        StopInternal(true);
        lock (_lock) {
            _wavPath = wavPath;
            _totalDataBytes = 0;
            try {
                _wavStream = new FileStream(wavPath, FileMode.Create, FileAccess.ReadWrite, FileShare.Read);
                WriteWavHeader(_wavStream, 0);
            } catch (Exception ex) {
                return "ERR:file=" + ex.Message;
            }

            WAVEFORMATEX fmt = new WAVEFORMATEX {
                wFormatTag = 1,
                nChannels = 1,
                nSamplesPerSec = 16000,
                nAvgBytesPerSec = 32000,
                nBlockAlign = 2,
                wBitsPerSample = 16,
                cbSize = 0
            };

            int rOpen = waveInOpen(out _hWaveIn, WAVE_MAPPER, ref fmt, _callback, IntPtr.Zero, CALLBACK_FUNCTION);
            if (rOpen != 0) {
                _wavStream.Dispose();
                _wavStream = null;
                return "ERR:waveInOpen=" + rOpen;
            }

            _hdrPtrs = new IntPtr[NUM_BUFFERS];
            _dataPtrs = new IntPtr[NUM_BUFFERS];
            int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
            for (int i = 0; i < NUM_BUFFERS; i++) {
                _dataPtrs[i] = Marshal.AllocHGlobal(BUF_BYTES);
                WAVEHDR hdr = new WAVEHDR {
                    lpData = _dataPtrs[i],
                    dwBufferLength = (uint)BUF_BYTES,
                    dwFlags = 0
                };
                _hdrPtrs[i] = Marshal.AllocHGlobal(hdrSize);
                Marshal.StructureToPtr(hdr, _hdrPtrs[i], false);
                waveInPrepareHeader(_hWaveIn, _hdrPtrs[i], hdrSize);
                waveInAddBuffer(_hWaveIn, _hdrPtrs[i], hdrSize);
            }

            _recording = true;
            int rStart = waveInStart(_hWaveIn);
            if (rStart != 0) {
                _recording = false;
                StopInternal(true);
                return "ERR:waveInStart=" + rStart;
            }
            return "REC_STARTED";
        }
    }

    public string Stop() {
        long bytes = StopInternal(false);
        return "STOPPED:" + bytes;
    }

    public string Cancel() {
        StopInternal(true);
        return "CANCELLED";
    }

    private long StopInternal(bool deleteFile) {
        _recording = false;
        IntPtr h;
        lock (_lock) {
            h = _hWaveIn;
            _hWaveIn = IntPtr.Zero;
        }
        if (h != IntPtr.Zero) {
            try { waveInStop(h); } catch {}
            try { waveInReset(h); } catch {}
            int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
            if (_hdrPtrs != null) {
                for (int i = 0; i < _hdrPtrs.Length; i++) {
                    if (_hdrPtrs[i] != IntPtr.Zero) {
                        try { waveInUnprepareHeader(h, _hdrPtrs[i], hdrSize); } catch {}
                        Marshal.FreeHGlobal(_hdrPtrs[i]);
                        _hdrPtrs[i] = IntPtr.Zero;
                    }
                    if (_dataPtrs != null && _dataPtrs[i] != IntPtr.Zero) {
                        Marshal.FreeHGlobal(_dataPtrs[i]);
                        _dataPtrs[i] = IntPtr.Zero;
                    }
                }
            }
            try { waveInClose(h); } catch {}
        }

        long total = 0;
        lock (_lock) {
            total = _totalDataBytes;
            if (_wavStream != null) {
                try {
                    if (!deleteFile) {
                        WriteWavHeader(_wavStream, (uint)Math.Min(uint.MaxValue - 44, _totalDataBytes));
                    }
                    _wavStream.Flush();
                    _wavStream.Dispose();
                } catch {}
                _wavStream = null;
            }
            if (deleteFile && !string.IsNullOrEmpty(_wavPath)) {
                try { if (File.Exists(_wavPath)) File.Delete(_wavPath); } catch {}
            }
        }
        return total;
    }
}
"@

$streamer = New-Object StudyWaveInStreamer
Write-Output "DAEMON_READY"
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq "EXIT") {
    $streamer.Cancel() | Out-Null
    break
  }
  if ($line.StartsWith("START ")) {
    $p = $line.Substring(6).Trim()
    $r = $streamer.Start($p)
    Write-Output $r
    [Console]::Out.Flush()
    continue
  }
  if ($line -eq "STOP") {
    $r = $streamer.Stop()
    Write-Output $r
    [Console]::Out.Flush()
    continue
  }
  if ($line -eq "CANCEL") {
    $r = $streamer.Cancel()
    Write-Output $r
    [Console]::Out.Flush()
    continue
  }
}