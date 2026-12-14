/**
 * Optional native audio backend for macOS and Linux.
 *
 * Windows keeps using the resident winmm PowerShell helpers.  On macOS/Linux
 * this module starts short-lived, on-demand processes with fixed arguments and
 * no shell:
 *
 *   macOS capture : sox -q -d -t raw -r 16000 -e signed-integer -b 16 -c 1 -L -
 *   macOS playback: sox -q -t raw -r <rate> -e signed-integer -b 16 -c 1 -L - -d
 *   Linux capture : arecord -q -t raw -f S16_LE -r 16000 -c 1 -   (ALSA)
 *   Linux playback: aplay -q -t raw -f S16_LE -r <rate> -c 1 -    (ALSA)
 *
 * Linux falls back to SoX when arecord/aplay are not both installed.  Capture
 * PCM is streamed to the existing voice-bridge handler and simultaneously
 * written to a disk WAV, so the existing ASR / stop / cancel paths keep working
 * unchanged.  No daemon, launch agent or package installation is performed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { createWavWriter } from './audio-wav.mjs';

export const CAPTURE_SAMPLE_RATE = 16000;
export const CAPTURE_CHANNELS = 1;
export const CAPTURE_BITS_PER_SAMPLE = 16;

const DEFAULT_STARTUP_GRACE_MS = 180;
const DEFAULT_STARTUP_TIMEOUT_MS = 5000;
const DEFAULT_KILL_GRACE_MS = 1500;
const MAX_STDERR_CHARS = 4000;

const SOX_CAPTURE_ARGS = Object.freeze([
  '-q', '-d',
  '-t', 'raw',
  '-r', String(CAPTURE_SAMPLE_RATE),
  '-e', 'signed-integer',
  '-b', String(CAPTURE_BITS_PER_SAMPLE),
  '-c', String(CAPTURE_CHANNELS),
  '-L',
  '-',
]);

const ALSA_CAPTURE_ARGS = Object.freeze([
  '-q',
  '-t', 'raw',
  '-f', 'S16_LE',
  '-r', String(CAPTURE_SAMPLE_RATE),
  '-c', String(CAPTURE_CHANNELS),
  '-',
]);

function soxPlayerArgs(sampleRate) {
  return [
    '-q',
    '-t', 'raw',
    '-r', String(sampleRate),
    '-e', 'signed-integer',
    '-b', String(CAPTURE_BITS_PER_SAMPLE),
    '-c', String(CAPTURE_CHANNELS),
    '-L',
    '-',
    '-d',
  ];
}

function alsaPlayerArgs(sampleRate) {
  return [
    '-q',
    '-t', 'raw',
    '-f', 'S16_LE',
    '-r', String(sampleRate),
    '-c', String(CAPTURE_CHANNELS),
    '-',
  ];
}

function findExecutable(command, env, fsImpl) {
  if (!command) return null;
  const text = String(command).trim();
  if (!text) return null;

  const hasSeparator = text.includes('/') || text.includes('\\');
  if (hasSeparator) {
    try {
      fsImpl.accessSync(text, fs.constants.X_OK);
      return text;
    } catch (_) {
      return null;
    }
  }

  const pathValue = env?.PATH || env?.Path || '';
  for (const dir of String(pathValue).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, text);
    try {
      fsImpl.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) {}
  }
  return null;
}

function installHint(platform) {
  return platform === 'darwin'
    ? 'macOS 可安装 SoX：brew install sox'
    : 'Linux 可安装 SoX（sox）或 ALSA 工具（alsa-utils）';
}

/**
 * Resolve the capture/playback command pair for a platform.
 * Exported so tests can verify fixed arguments without spawning anything.
 */
export function resolvePosixAudioSpec({
  platform = process.platform,
  env = process.env,
  whichFn,
  fsImpl = fs,
} = {}) {
  const rawMode = String(env?.STUDY_AUDIO_BACKEND || 'auto').trim().toLowerCase();
  const mode = !rawMode || rawMode === 'auto' ? 'auto' : rawMode;

  if (['off', 'none', 'disabled', 'false', '0'].includes(mode)) {
    return {
      ok: false,
      code: 'disabled',
      message: '系统音频后端已通过 STUDY_AUDIO_BACKEND=off 禁用；文字学习不受影响。',
    };
  }

  if (platform !== 'darwin' && platform !== 'linux') {
    return {
      ok: false,
      code: 'unsupported',
      message: `当前系统（${platform}）没有可用的原生音频后端；文字学习不受影响。`,
    };
  }

  if (mode !== 'auto' && mode !== 'sox' && mode !== 'alsa') {
    return {
      ok: false,
      code: 'invalid_mode',
      message: `未知的 STUDY_AUDIO_BACKEND=${mode}；可用 auto、sox、alsa、off；文字学习不受影响。`,
    };
  }

  if (mode === 'alsa' && platform !== 'linux') {
    return {
      ok: false,
      code: 'invalid_platform',
      message: 'ALSA 后端仅适用于 Linux；macOS 请使用 SoX（STUDY_AUDIO_BACKEND=sox）。文字学习不受影响。',
    };
  }

  const which = typeof whichFn === 'function'
    ? whichFn
    : (command) => findExecutable(command, env, fsImpl);

  const soxCommand = env?.STUDY_SOX_CMD || 'sox';
  const arecordCommand = env?.STUDY_ARECORD_CMD || 'arecord';
  const aplayCommand = env?.STUDY_APLAY_CMD || 'aplay';

  const soxPath = which(soxCommand);
  const arecordPath = platform === 'linux' ? which(arecordCommand) : null;
  const aplayPath = platform === 'linux' ? which(aplayCommand) : null;

  const alsaComplete = Boolean(arecordPath && aplayPath);
  const useAlsa = platform === 'linux' && (mode === 'alsa' || (mode === 'auto' && alsaComplete));

  if (useAlsa) {
    if (!alsaComplete) {
      return {
        ok: false,
        code: 'missing_alsa',
        message: `未找到 ALSA 录音/播放程序（${arecordCommand} / ${aplayCommand}，ENOENT）。${installHint(platform)}；文字学习不受影响。`,
      };
    }
    return {
      ok: true,
      kind: 'alsa',
      capture: { command: arecordPath, args: [...ALSA_CAPTURE_ARGS] },
      player: { command: aplayPath, args: (sampleRate) => alsaPlayerArgs(sampleRate) },
    };
  }

  if (platform === 'darwin' || mode === 'sox' || mode === 'auto') {
    if (!soxPath) {
      return {
        ok: false,
        code: 'missing_sox',
        message: `未找到 SoX（${soxCommand}，ENOENT）。${installHint(platform)}；文字学习不受影响。`,
      };
    }
    return {
      ok: true,
      kind: 'sox',
      capture: { command: soxPath, args: [...SOX_CAPTURE_ARGS] },
      player: { command: soxPath, args: (sampleRate) => soxPlayerArgs(sampleRate) },
    };
  }

  return {
    ok: false,
    code: 'missing_program',
    message: `未找到可用的系统音频程序（ENOENT）。${installHint(platform)}；文字学习不受影响。`,
  };
}

function errorDetail(error) {
  return String(error?.message || error || '').replace(/\s+/g, ' ').trim().slice(0, 220);
}

function programError(error, platform) {
  const raw = errorDetail(error);
  return new Error(
    `本地音频程序不可用（ENOENT${raw ? `: ${raw}` : ''}）。${installHint(platform)}；无需安装守护，文字学习不受影响。`
  );
}

function cleanStderr(stderr) {
  return String(stderr || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' ')
    .slice(-240);
}

function captureDeviceError(stderr, code, signal) {
  const detail = cleanStderr(stderr);
  const reason = detail || `进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`;
  return new Error(`录音设备不可用（${reason}）。请检查系统默认麦克风；仍可使用文字学习。`);
}

function playerDeviceError(stderr, code, signal) {
  const detail = cleanStderr(stderr);
  const reason = detail || `进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`;
  return new Error(`播放设备不可用（${reason}）。请检查系统默认扬声器/耳机；仍可使用文字学习。`);
}

function pcmLevel(chunk) {
  const samples = Math.floor(chunk.length / 2);
  if (samples <= 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples; i += 1) {
    const sample = chunk.readInt16LE(i * 2);
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / samples);
  return Math.min(100, Math.round((rms / 4500) * 100));
}

function killChild(child, signal) {
  if (!child) return;
  try {
    if (!child.killed && child.exitCode === null) child.kill(signal);
  } catch (_) {}
}

/**
 * Create the macOS/Linux audio backend.
 *
 * The returned object implements the same command surface the Windows
 * PowerShell daemons expose to server/voice-bridge.mjs:
 *   ensureMicDaemon / sendMicCmd / ensurePlayerDaemon / sendPlayerCmd
 * plus writeChunk / isPlayerActive / isMicActive / dispose.
 */
export function createPosixAudioBackend({
  platform = process.platform,
  env = process.env,
  spawnFn = nodeSpawn,
  whichFn,
  onPcmLine = () => {},
  fsImpl = fs,
  now = Date.now,
  startupGraceMs = DEFAULT_STARTUP_GRACE_MS,
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
} = {}) {
  let mic = null;
  let player = null;
  let disposed = false;

  function resolveSpec() {
    return resolvePosixAudioSpec({ platform, env, whichFn, fsImpl });
  }

  function throwIfDisposed() {
    if (disposed) throw new Error('音频后端已关闭');
  }

  async function ensureMicDaemon() {
    throwIfDisposed();
    const spec = resolveSpec();
    if (!spec.ok) throw new Error(spec.message);
    return true;
  }

  async function ensurePlayerDaemon() {
    throwIfDisposed();
    const spec = resolveSpec();
    if (!spec.ok) throw new Error(spec.message);
    return true;
  }

  function finalizeCapture(state, deleteFile) {
    if (!state || state.finalized) {
      return state?.finalizeResult || { dataBytes: state?.dataBytes || 0, deleted: Boolean(deleteFile), wavPath: state?.rawWavPath || '' };
    }
    state.finalized = true;
    state.stopping = true;
    let result;
    try {
      result = state.writer.finalize({ deleteFile });
    } catch (error) {
      result = { dataBytes: state.dataBytes, deleted: Boolean(deleteFile), wavPath: state.rawWavPath, error: errorDetail(error) };
    }
    state.finalizeResult = result;
    state.dataBytes = Number(result?.dataBytes) || state.dataBytes;
    if (mic === state) mic = null;
    for (const resolve of state.closeResolvers.splice(0)) {
      try { resolve(); } catch (_) {}
    }
    return result;
  }

  function onCaptureData(state, rawChunk) {
    if (!state || mic !== state || state.stopping || state.finalized) return;
    if (!rawChunk || rawChunk.length === 0) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);

    if (state.writer.write(chunk)) {
      state.dataBytes = state.writer.dataBytes;
    }

    const line = `PCM:${pcmLevel(chunk)}:${chunk.toString('base64')}`;
    try { onPcmLine(line); } catch (_) {}

    if (!state.ready) {
      state.ready = true;
      state.markReady?.();
    }
  }

  function waitForCaptureReady(state, timeoutMs = startupTimeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let graceTimer = null;
      let hardTimer = null;

      const cleanup = () => {
        if (graceTimer) clearTimeout(graceTimer);
        if (hardTimer) clearTimeout(hardTimer);
        graceTimer = null;
        hardTimer = null;
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        state.ready = true;
        cleanup();
        resolve('REC_STARTED');
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      state.markReady = succeed;
      state.markFailed = fail;

      const armGrace = () => {
        if (settled || graceTimer) return;
        graceTimer = setTimeout(() => {
          if (mic === state && !state.stopping && !state.finalized) succeed();
        }, Math.max(0, startupGraceMs));
      };
      // A successful spawn means the OS accepted the command.  Start the short
      // "still alive" grace window only then, so a late spawn failure is
      // reported as an error instead of a false REC_STARTED.
      if (state.child.pid) armGrace();
      state.child.once('spawn', armGrace);

      hardTimer = setTimeout(() => {
        fail(new Error('录音启动超时，请检查系统默认麦克风；仍可使用文字学习。'));
      }, Math.max(1, Math.min(startupTimeoutMs, timeoutMs)));

      state.child.once('error', (error) => fail(programError(error, platform)));
      state.child.once('close', (code, signal) => {
        if (!state.ready) {
          state.cancelRequested = true;
          fail(captureDeviceError(state.stderr, code, signal));
        }
      });
    });
  }

  async function startCapture(rawWavPath, timeoutMs = startupTimeoutMs) {
    const spec = resolveSpec();
    if (!spec.ok) throw new Error(spec.message);
    if (mic) await stopCapture({ cancel: true, quiet: true });

    let writer;
    try {
      writer = createWavWriter(rawWavPath, {
        sampleRate: CAPTURE_SAMPLE_RATE,
        channels: CAPTURE_CHANNELS,
        bitsPerSample: CAPTURE_BITS_PER_SAMPLE,
        fsImpl,
      });
    } catch (error) {
      throw new Error(`无法创建录音文件（${errorDetail(error)}）`);
    }

    let child;
    try {
      child = spawnFn(spec.capture.command, [...spec.capture.args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      try { writer.finalize({ deleteFile: true }); } catch (_) {}
      throw programError(error, platform);
    }

    const state = {
      child,
      writer,
      rawWavPath,
      startedAt: now(),
      dataBytes: 0,
      stderr: '',
      ready: false,
      stopping: false,
      finalized: false,
      cancelRequested: false,
      closeResolvers: [],
      finalizeResult: null,
      markReady: null,
      markFailed: null,
    };
    mic = state;

    child.on('error', () => {});
    child.stdout?.on('data', (chunk) => onCaptureData(state, chunk));
    if (typeof child.stderr?.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stderr?.on('data', (text) => {
      state.stderr = (state.stderr + String(text)).slice(-MAX_STDERR_CHARS);
    });

    child.once('close', (code, signal) => {
      state.exitCode = code;
      state.exitSignal = signal;
      if (!state.ready && state.markFailed) {
        state.cancelRequested = true;
        state.markFailed(captureDeviceError(state.stderr, code, signal));
      }
      finalizeCapture(state, state.cancelRequested);
    });

    try {
      return await waitForCaptureReady(state, timeoutMs);
    } catch (error) {
      await stopCapture({ cancel: true, quiet: true });
      throw error;
    }
  }

  async function stopCapture({ cancel = false, quiet = false } = {}) {
    const state = mic;
    if (!state) return cancel ? 'CANCELLED' : 'STOPPED:0';

    state.stopping = true;
    state.cancelRequested = Boolean(cancel);
    if (!state.ready && state.markFailed) {
      state.markFailed(new Error(cancel ? '录音已取消' : '录音已停止'));
    }

    killChild(state.child, 'SIGTERM');

    await new Promise((resolve) => {
      let done = false;
      let forceTimer = null;
      let waitTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(forceTimer);
        clearTimeout(waitTimer);
        resolve();
      };
      state.closeResolvers.push(finish);
      forceTimer = setTimeout(() => killChild(state.child, 'SIGKILL'), Math.max(0, killGraceMs));
      waitTimer = setTimeout(finish, Math.max(1, killGraceMs + 100));
    });

    const result = finalizeCapture(state, cancel);
    if (quiet) return cancel ? 'CANCELLED' : `STOPPED:${result.dataBytes || 0}`;
    return cancel ? 'CANCELLED' : `STOPPED:${result.dataBytes || 0}`;
  }

  async function sendMicCmd(cmdLine, timeoutMs = 8000) {
    throwIfDisposed();
    const line = String(cmdLine || '').trim();
    if (line === 'EXIT') {
      await dispose();
      return 'BYE';
    }
    if (line === 'STOP') return stopCapture({ cancel: false });
    if (line === 'CANCEL') return stopCapture({ cancel: true });

    const start = line.match(/^START\s+(.+)$/);
    if (start) return startCapture(start[1].trim(), timeoutMs);
    if (line === 'START') return 'ERR:missing_path';
    return 'ERR:unknown_command';
  }

  function stopPlayer() {
    const state = player;
    if (!state) return 'PLAY_STOPPED';
    player = null;
    state.stopping = true;
    // SIGKILL is intentional: barge-in must drop already queued audio now.
    killChild(state.child, 'SIGKILL');
    try { state.child.stdin?.end?.(); } catch (_) {}
    return 'PLAY_STOPPED';
  }

  function waitForPlayerReady(state, timeoutMs = startupTimeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let graceTimer = null;
      let hardTimer = null;

      const cleanup = () => {
        if (graceTimer) clearTimeout(graceTimer);
        if (hardTimer) clearTimeout(hardTimer);
        graceTimer = null;
        hardTimer = null;
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (player === state) resolve('PLAY_READY');
        else reject(playerDeviceError(state.stderr, state.exitCode, state.exitSignal));
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      state.markReady = succeed;
      state.markFailed = fail;

      const armGrace = () => {
        if (settled || graceTimer) return;
        graceTimer = setTimeout(() => {
          if (player === state && !state.stopping) succeed();
        }, Math.max(0, startupGraceMs));
      };
      if (state.child.pid) armGrace();
      state.child.once('spawn', armGrace);

      hardTimer = setTimeout(() => {
        fail(new Error('播放器启动超时，请检查系统默认扬声器/耳机；仍可使用文字学习。'));
      }, Math.max(1, Math.min(startupTimeoutMs, timeoutMs)));

      state.child.once('error', (error) => fail(programError(error, platform)));
      state.child.once('close', (code, signal) => {
        state.exitCode = code;
        state.exitSignal = signal;
        if (!state.ready) fail(playerDeviceError(state.stderr, code, signal));
      });
    });
  }

  async function beginPlayer(sampleRate, timeoutMs = 4000) {
    const spec = resolveSpec();
    if (!spec.ok) throw new Error(spec.message);

    const rate = Number(sampleRate || 24000);
    if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) return 'ERR:invalid_rate';

    stopPlayer();

    let child;
    try {
      child = spawnFn(spec.player.command, spec.player.args(rate), {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw programError(error, platform);
    }

    const state = {
      child,
      sampleRate: rate,
      startedAt: now(),
      stderr: '',
      stopping: false,
      ready: false,
      exitCode: null,
      exitSignal: null,
      markReady: null,
      markFailed: null,
    };
    player = state;

    child.on('error', () => {});
    if (typeof child.stderr?.setEncoding === 'function') child.stderr.setEncoding('utf8');
    child.stderr?.on('data', (text) => {
      state.stderr = (state.stderr + String(text)).slice(-MAX_STDERR_CHARS);
    });
    child.stdin?.on('error', () => {
      if (player === state) player = null;
    });

    child.once('close', (code, signal) => {
      state.exitCode = code;
      state.exitSignal = signal;
      if (player === state) player = null;
      if (!state.ready && state.markFailed) {
        state.markFailed(playerDeviceError(state.stderr, code, signal));
      }
    });

    try {
      return await waitForPlayerReady(state, timeoutMs);
    } catch (error) {
      if (player === state) stopPlayer();
      throw error;
    }
  }

  async function sendPlayerCmd(cmdLine, timeoutMs = 4000) {
    throwIfDisposed();
    const line = String(cmdLine || '').trim();
    if (line === 'STOP') return stopPlayer();
    if (line === 'STATUS') return 'PENDING:0';
    if (line === 'EXIT') {
      stopPlayer();
      await dispose();
      return 'BYE';
    }
    if (line.startsWith('BEGIN')) {
      const parts = line.split(/\s+/);
      return beginPlayer(parts[1] || 24000, timeoutMs);
    }
    if (line.startsWith('CHUNK:')) {
      try {
        writeChunk(Buffer.from(line.slice(6), 'base64'));
        return 'OK';
      } catch (_) {
        return 'ERR:bad_chunk';
      }
    }
    return 'ERR:unknown_command';
  }

  function writeChunk(chunk) {
    const state = player;
    if (!state || state.stopping || !chunk || chunk.length === 0) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    try {
      if (state.child.stdin?.writable === false) return false;
      state.child.stdin.write(buf);
      return true;
    } catch (_) {
      if (player === state) stopPlayer();
      return false;
    }
  }

  function isPlayerActive() {
    return Boolean(
      player &&
      !player.stopping &&
      player.child &&
      player.child.exitCode === null &&
      !player.child.killed
    );
  }

  function isMicActive() {
    return Boolean(mic && !mic.stopping && !mic.finalized);
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    try { stopPlayer(); } catch (_) {}
    if (mic) {
      try { await stopCapture({ cancel: true, quiet: true }); } catch (_) {}
    }
  }

  return {
    platform,
    ensureMicDaemon,
    sendMicCmd,
    ensurePlayerDaemon,
    sendPlayerCmd,
    writeChunk,
    isPlayerActive,
    isMicActive,
    stopPlayer,
    dispose,
  };
}

export default createPosixAudioBackend;
