/**
 * Study Studio — Embedded Streaming Voice Bridge (Real-Time ASR + Real-Time TTS)
 *
 * Architecture (empirically benchmarked 2026-12-07):
 * - Brain = 100% Antigravity (never let a small audio model think/grade).
 * - Ears  = Windows: resident winmm.dll waveInOpen daemon (16kHz 16-bit mono PCM @ 100ms chunks)
 *           macOS/Linux: on-demand SoX or ALSA capture process (server/audio-posix.mjs)
 *           + DashScope paraformer-realtime-v2 WebSocket (live subtitles while speaking,
 *             ~0.2s stop-to-send latency)
 *           + continuous disk backup WAV (study-mic-last.wav) with automatic qwen3-asr-flash
 *             32kbps MP3 fallback & >4min auto-chunking so a recording is NEVER lost.
 * - Mouth = Windows: resident winmm.dll waveOutOpen streaming PCM player
 *           macOS/Linux: on-demand SoX or ALSA playback process
 *           + DashScope qwen3-tts-flash SSE streaming (~0.45s Time-To-First-Audio, instant mute).
 *           If the platform audio program/device is missing, text learning keeps working.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createPosixAudioBackend } from './audio-posix.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = __dirname;
const MIC_STREAM_HELPER = path.join(PLUGIN_ROOT, 'voice', 'mic-stream.ps1');
const PCM_PLAYER_HELPER = path.join(PLUGIN_ROOT, 'voice', 'pcm-player.ps1');
const LAST_SAVED_WAV = path.join(os.tmpdir(), 'study-mic-last.wav');

/**
 * Optional usage-log directory. Only an explicit, already-expanded
 * STUDY_WORKSPACE is accepted; unresolved template values must never become a
 * literal directory name in the current working directory.
 */
export function resolveVoiceRunsDir(env = process.env) {
  const raw = String(env?.STUDY_WORKSPACE || '').trim();
  if (!raw || raw.includes('${') || raw.includes('}')) return null;
  return path.join(path.resolve(raw), 'runs');
}

// Hard safety cap: 6 minutes (360s). When reached, auto-stop & preserve (NEVER silently delete!).
const MAX_RECORD_MS = 360_000;
const CHUNK_THRESHOLD_SEC = 240;
const CHUNK_SEGMENT_SEC = 210;

let micDaemon = null; // { child, readyPromise, waiters: [] }
let playerDaemon = null; // { child, readyPromise, waiters: [] }
let activeRec = null; // Live streaming recording session
let autoSavedRec = null; // Preserved session if 6-min cap auto-stopped
let lastSavedMeta = null; // { wavPath, durationSec, savedAt } for one-click retry
let activeTts = null; // { abortCtrl, startedAt, speaking: boolean }
let activeCall = null; // Full-duplex realtime phone interview session

function resolveFfmpeg() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function readDashScopeKey() {
  return process.env.DASHSCOPE_API_KEY?.trim() || null;
}

function safeUnlink(p) {
  if (!p) return;
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

function safeRmDir(d) {
  if (!d) return;
  try {
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  } catch (_) {}
}

function preserveLastWav(srcWav, durationSec) {
  try {
    if (srcWav && fs.existsSync(srcWav) && fs.statSync(srcWav).size >= 200) {
      if (path.resolve(srcWav) !== path.resolve(LAST_SAVED_WAV)) {
        fs.copyFileSync(srcWav, LAST_SAVED_WAV);
      }
      lastSavedMeta = { wavPath: LAST_SAVED_WAV, durationSec, savedAt: Date.now() };
      return LAST_SAVED_WAV;
    }
  } catch (_) {}
  return srcWav;
}

function estimateWavDurationSec(wavPath, fallbackSec = 0) {
  try {
    const fd = fs.openSync(wavPath, 'r');
    const hdr = Buffer.alloc(44);
    const n = fs.readSync(fd, hdr, 0, 44, 0);
    fs.closeSync(fd);
    if (n >= 44 && hdr.toString('ascii', 0, 4) === 'RIFF' && hdr.toString('ascii', 8, 12) === 'WAVE') {
      const byteRate = hdr.readUInt32LE(28);
      if (byteRate > 0) {
        const fileSize = fs.statSync(wavPath).size;
        return Number((Math.max(0, fileSize - 44) / byteRate).toFixed(1));
      }
    }
  } catch (_) {}
  return fallbackSec;
}

function logVoiceUsage(model, tokens, seconds, ok, error = '') {
  try {
    const runsDir = resolveVoiceRunsDir();
    if (!runsDir) return;
    fs.mkdirSync(runsDir, { recursive: true });
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(
      now.getSeconds()
    ).padStart(2, '0')}`;
    const outPath = path.join(runsDir, `voice-${stamp}-${model}.json`);
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          source: 'study-studio-streaming-voice',
          timestamp: now.toISOString(),
          results: [{ name: model, model, ok, seconds, tokens, error: error || undefined }],
        },
        null,
        2
      ),
      'utf8'
    );
  } catch (_) {}
}

/* ---------------- Resident Mic PCM Streamer Daemon ---------------- */

function handleMicPcmLine(line) {
  // Format: PCM:<rms0..100>:<base64>
  if (!activeRec && !activeCall) return;
  const firstColon = line.indexOf(':');
  const secondColon = line.indexOf(':', firstColon + 1);
  if (secondColon < 0) return;
  const level = Number(line.slice(firstColon + 1, secondColon)) || 0;
  const b64 = line.slice(secondColon + 1);

  if (activeCall) {
    activeCall.micLevel = level;
    if (
      b64 &&
      !activeCall.muted &&
      activeCall.wsReady &&
      activeCall.ws &&
      activeCall.ws.readyState === WebSocket.OPEN
    ) {
      try {
        activeCall.ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }));
        activeCall.pcmBytesSent += Math.floor((b64.length * 3) / 4);
      } catch (_) {}
    }
    return;
  }

  if (!activeRec) return;
  activeRec.micLevel = level;
  if (!b64) return;
  const pcmBuf = Buffer.from(b64, 'base64');
  activeRec.pcmBytes += pcmBuf.length;

  const asr = activeRec.asr;
  if (!asr || asr.failed) return;
  if (asr.taskStarted && asr.ws && asr.ws.readyState === WebSocket.OPEN) {
    try {
      asr.ws.send(pcmBuf);
    } catch (_) {
      asr.failed = true;
      asr.state = 'fallback';
    }
  } else if (!asr.finished) {
    // Buffer audio captured during the ~200ms WebSocket handshake so first word is NEVER clipped
    asr.pendingPcm.push(pcmBuf);
    if (asr.pendingPcm.length > 150) asr.pendingPcm.shift();
  }
}

/* ---------------- Platform audio backend dispatch ---------------- */

let posixAudio = null;
let posixAudioFactory = null;
let audioPlatformOverride = null;

function currentAudioPlatform() {
  return audioPlatformOverride || process.platform;
}

function isWindowsAudio() {
  return currentAudioPlatform() === 'win32';
}

function getPosixAudio() {
  if (posixAudio) return posixAudio;
  const factory = posixAudioFactory || ((options) => createPosixAudioBackend(options));
  posixAudio = factory({
    platform: currentAudioPlatform(),
    onPcmLine: handleMicPcmLine,
  });
  return posixAudio;
}

/**
 * Test-only seam: inject a fake POSIX backend or platform so the public
 * recording / full-duplex entry points can be tested without real hardware.
 * Production calls leave all overrides null.
 */
export function __setAudioForTests({ platform, backend, factory } = {}) {
  if (platform) audioPlatformOverride = platform;
  if (backend) {
    posixAudio = backend;
    posixAudioFactory = null;
  } else if (typeof factory === 'function') {
    posixAudio = null;
    posixAudioFactory = factory;
  }
}

export function __resetAudioForTests() {
  try {
    const closing = posixAudio?.dispose?.();
    if (closing && typeof closing.catch === 'function') closing.catch(() => {});
  } catch (_) {}
  posixAudio = null;
  posixAudioFactory = null;
  audioPlatformOverride = null;
}

export function ensureMicDaemon() {
  if (!isWindowsAudio()) return getPosixAudio().ensureMicDaemon();
  if (micDaemon && !micDaemon.child.killed && micDaemon.child.exitCode === null) {
    return micDaemon.readyPromise;
  }
  if (!fs.existsSync(MIC_STREAM_HELPER)) {
    return Promise.reject(new Error(`找不到实时录音助手：${MIC_STREAM_HELPER}`));
  }

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', MIC_STREAM_HELPER],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  );

  const waiters = [];
  let lineBuf = '';
  let resolveReady;
  let rejectReady;
  let isReady = false;

  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const bootTimer = setTimeout(() => {
    if (!isReady) {
      try { child.kill(); } catch (_) {}
      rejectReady(new Error('预热实时麦克风守护进程超时'));
    }
  }, 12_000);

  child.once('error', (error) => {
    clearTimeout(bootTimer);
    rejectReady(error);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    lineBuf += chunk;
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!isReady && line === 'DAEMON_READY') {
        isReady = true;
        clearTimeout(bootTimer);
        resolveReady(true);
        continue;
      }
      if (line.startsWith('PCM:')) {
        handleMicPcmLine(line);
        continue;
      }
      const next = waiters.shift();
      if (next) next.resolve(line);
    }
  });

  child.on('close', () => {
    clearTimeout(bootTimer);
    if (!isReady) rejectReady(new Error('实时麦克风守护进程提前退出'));
    while (waiters.length) {
      waiters.shift().reject(new Error('实时麦克风守护进程已断开'));
    }
    if (micDaemon?.child === child) micDaemon = null;
  });

  micDaemon = { child, readyPromise, waiters };
  return readyPromise;
}

export async function sendMicCmd(cmdLine, timeoutMs = 8000) {
  if (!isWindowsAudio()) return getPosixAudio().sendMicCmd(cmdLine, timeoutMs);
  await ensureMicDaemon();
  if (!micDaemon) throw new Error('麦克风守护进程不可用');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const idx = micDaemon?.waiters.findIndex((w) => w.resolve === onRes);
      if (idx >= 0) micDaemon.waiters.splice(idx, 1);
      reject(new Error(`麦克风指令超时: ${cmdLine.split(' ')[0]}`));
    }, timeoutMs);
    const onRes = (val) => {
      clearTimeout(t);
      resolve(val);
    };
    const onRej = (err) => {
      clearTimeout(t);
      reject(err);
    };
    micDaemon.waiters.push({ resolve: onRes, reject: onRej });
    micDaemon.child.stdin.write(cmdLine + '\n', 'utf8');
  });
}

/* ---------------- Resident Streaming PCM Player Daemon ---------------- */

export function ensurePlayerDaemon() {
  if (!isWindowsAudio()) return getPosixAudio().ensurePlayerDaemon();
  if (playerDaemon && !playerDaemon.child.killed && playerDaemon.child.exitCode === null) {
    return playerDaemon.readyPromise;
  }
  if (!fs.existsSync(PCM_PLAYER_HELPER)) {
    return Promise.reject(new Error(`找不到流式播放助手：${PCM_PLAYER_HELPER}`));
  }

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PCM_PLAYER_HELPER],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  );

  const waiters = [];
  let lineBuf = '';
  let resolveReady;
  let rejectReady;
  let isReady = false;

  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const bootTimer = setTimeout(() => {
    if (!isReady) {
      try { child.kill(); } catch (_) {}
      rejectReady(new Error('预热流式音频播放器超时'));
    }
  }, 12_000);

  child.once('error', (error) => {
    clearTimeout(bootTimer);
    rejectReady(error);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    lineBuf += chunk;
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!isReady && line === 'PLAYER_READY') {
        isReady = true;
        clearTimeout(bootTimer);
        resolveReady(true);
        continue;
      }
      const next = waiters.shift();
      if (next) next.resolve(line);
    }
  });

  child.on('close', () => {
    clearTimeout(bootTimer);
    if (!isReady) rejectReady(new Error('流式音频播放器提前退出'));
    while (waiters.length) {
      waiters.shift().reject(new Error('流式音频播放器已断开'));
    }
    if (playerDaemon?.child === child) playerDaemon = null;
  });

  playerDaemon = { child, readyPromise, waiters };
  return readyPromise;
}

export async function sendPlayerCmd(cmdLine, timeoutMs = 4000) {
  if (!isWindowsAudio()) return getPosixAudio().sendPlayerCmd(cmdLine, timeoutMs);
  await ensurePlayerDaemon();
  if (!playerDaemon) throw new Error('播放器不可用');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const idx = playerDaemon?.waiters.findIndex((w) => w.resolve === onRes);
      if (idx >= 0) playerDaemon.waiters.splice(idx, 1);
      reject(new Error(`播放器指令超时: ${cmdLine.split(' ')[0]}`));
    }, timeoutMs);
    const onRes = (val) => {
      clearTimeout(t);
      resolve(val);
    };
    const onRej = (err) => {
      clearTimeout(t);
      reject(err);
    };
    playerDaemon.waiters.push({ resolve: onRes, reject: onRej });
    playerDaemon.child.stdin.write(cmdLine + '\n', 'utf8');
  });
}

function writePlayerChunkFireAndForget(pcmBuf) {
  if (!isWindowsAudio()) {
    getPosixAudio().writeChunk(pcmBuf);
    return;
  }
  if (!playerDaemon || playerDaemon.child.killed || playerDaemon.child.exitCode !== null) return;
  if (!pcmBuf || pcmBuf.length === 0) return;
  try {
    playerDaemon.child.stdin.write('CHUNK:' + pcmBuf.toString('base64') + '\n', 'utf8');
  } catch (_) {}
}

export function warmUpMicDaemon() {
  // macOS/Linux have no resident daemon: probe nothing until a real START/BEGIN,
  // so a missing SoX/ALSA program never breaks text learning or startup.
  if (!isWindowsAudio()) return;
  ensureMicDaemon().catch(() => {});
  ensurePlayerDaemon().catch(() => {});
}

/* ---------------- DashScope Paraformer-Realtime-v2 Streaming ASR ---------------- */

function createRealtimeAsrSession(apiKey) {
  const taskId = crypto.randomUUID().replace(/-/g, '');
  const asr = {
    taskId,
    ws: null,
    state: 'connecting', // connecting | streaming | finished | fallback
    taskStarted: false,
    finished: false,
    failed: false,
    error: '',
    pendingPcm: [],
    committedSegments: [],
    partialText: '',
    liveText: '',
    resolveFinished: null,
    finishedPromise: null,
  };

  asr.finishedPromise = new Promise((resolve) => {
    asr.resolveFinished = resolve;
  });

  if (!apiKey || typeof WebSocket !== 'function') {
    asr.failed = true;
    asr.state = 'fallback';
    asr.resolveFinished('');
    return asr;
  }

  try {
    const ws = new WebSocket('wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    asr.ws = ws;

    ws.addEventListener('open', () => {
      if (asr.finished) {
        try { ws.close(); } catch (_) {}
        return;
      }
      ws.send(
        JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio',
            task: 'asr',
            function: 'recognition',
            model: 'paraformer-realtime-v2',
            parameters: {
              format: 'pcm',
              sample_rate: 16000,
              language_hints: ['zh', 'en'],
              punctuation_prediction_enabled: true,
              inverse_text_normalization_enabled: true,
            },
            input: {},
          },
        })
      );
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        const evt = msg?.header?.event;
        if (evt === 'task-started') {
          asr.taskStarted = true;
          asr.state = 'streaming';
          while (asr.pendingPcm.length > 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(asr.pendingPcm.shift());
          }
        } else if (evt === 'result-generated') {
          const s = msg?.payload?.output?.sentence;
          if (s && typeof s.text === 'string') {
            const t = s.text.trim();
            if (s.sentence_end) {
              if (t) asr.committedSegments.push(t);
              asr.partialText = '';
            } else {
              asr.partialText = t;
            }
            asr.liveText = [...asr.committedSegments, asr.partialText].filter(Boolean).join('');
          }
        } else if (evt === 'task-finished') {
          asr.finished = true;
          asr.state = 'finished';
          asr.liveText = [...asr.committedSegments, asr.partialText].filter(Boolean).join('').trim();
          asr.resolveFinished(asr.liveText);
          try { ws.close(); } catch (_) {}
        } else if (evt === 'task-failed') {
          asr.failed = true;
          asr.state = 'fallback';
          asr.error = msg?.header?.error_message || 'streaming asr failed';
          asr.resolveFinished(asr.liveText);
          try { ws.close(); } catch (_) {}
        }
      } catch (_) {}
    });

    ws.addEventListener('error', () => {
      asr.failed = true;
      asr.state = 'fallback';
      asr.resolveFinished(asr.liveText);
    });

    ws.addEventListener('close', () => {
      if (!asr.finished) {
        asr.finished = true;
        if (!asr.liveText) asr.failed = true;
        asr.resolveFinished(asr.liveText);
      }
    });
  } catch (e) {
    asr.failed = true;
    asr.state = 'fallback';
    asr.error = e?.message || String(e);
    asr.resolveFinished('');
  }

  return asr;
}

async function finishRealtimeAsr(asr, timeoutMs = 2600) {
  if (!asr || asr.failed) return { ok: false, transcript: '' };
  if (asr.finished) {
    return { ok: Boolean(asr.liveText), transcript: asr.liveText };
  }
  try {
    if (asr.ws && asr.ws.readyState === WebSocket.OPEN && asr.taskStarted) {
      // Flush any trailing buffered chunks + 200ms tail silence for clean endpointing
      while (asr.pendingPcm.length > 0) {
        asr.ws.send(asr.pendingPcm.shift());
      }
      asr.ws.send(Buffer.alloc(6400));
      asr.ws.send(
        JSON.stringify({
          header: { action: 'finish-task', task_id: asr.taskId, streaming: 'duplex' },
          payload: { input: {} },
        })
      );
    } else if (!asr.taskStarted) {
      try { asr.ws?.close(); } catch (_) {}
      return { ok: false, transcript: '' };
    }
  } catch (_) {
    return { ok: false, transcript: asr.liveText || '' };
  }

  const text = await Promise.race([
    asr.finishedPromise,
    new Promise((r) => setTimeout(() => r(asr.liveText || ''), timeoutMs)),
  ]);
  try { asr.ws?.close(); } catch (_) {}
  const clean = String(text || '').trim();
  return { ok: Boolean(clean), transcript: clean };
}

function abortRealtimeAsr(asr) {
  if (!asr) return;
  asr.finished = true;
  asr.failed = true;
  try { asr.ws?.close(); } catch (_) {}
  asr.resolveFinished?.('');
}

/* ---------------- Public Voice Status & Live Poll ---------------- */

export function getVoiceStatus() {
  const hasLast = Boolean(
    (lastSavedMeta && fs.existsSync(lastSavedMeta.wavPath)) || fs.existsSync(LAST_SAVED_WAV)
  );
  return {
    recording: Boolean(activeRec),
    autoStopped: Boolean(autoSavedRec),
    startedAt: activeRec ? activeRec.startedAt : null,
    speaking: Boolean(activeTts?.speaking),
    hasLastRecording: hasLast,
    lastDurationSec: lastSavedMeta?.durationSec || null,
    maxRecordSec: Math.round(MAX_RECORD_MS / 1000),
  };
}

export function pollLiveTranscript() {
  if (activeRec) {
    const elapsedSec = Math.floor((Date.now() - activeRec.startedAt) / 1000);
    return {
      recording: true,
      autoStopped: false,
      elapsedSec,
      liveText: activeRec.asr?.liveText || '',
      committedText: (activeRec.asr?.committedSegments || []).join(''),
      partialText: activeRec.asr?.partialText || '',
      micLevel: activeRec.micLevel || 0,
      streamState: activeRec.asr?.state || 'fallback',
    };
  }
  if (autoSavedRec) {
    return {
      recording: false,
      autoStopped: true,
      elapsedSec: Math.round(autoSavedRec.durationSec || 0),
      liveText: autoSavedRec.liveText || '',
      committedText: autoSavedRec.liveText || '',
      partialText: '',
      micLevel: 0,
      streamState: 'finished',
    };
  }
  return {
    recording: false,
    autoStopped: false,
    elapsedSec: 0,
    liveText: '',
    committedText: '',
    partialText: '',
    micLevel: 0,
    streamState: 'idle',
  };
}

export function stopSpeaking() {
  let stopped = false;
  if (activeTts) {
    stopped = true;
    try { activeTts.abortCtrl.abort(); } catch (_) {}
    activeTts.speaking = false;
    activeTts = null;
  }
  if (!isWindowsAudio()) {
    if (posixAudio?.isPlayerActive()) {
      stopped = true;
      posixAudio.sendPlayerCmd('STOP', 1500).catch(() => {});
    }
  } else if (playerDaemon && !playerDaemon.child.killed && playerDaemon.child.exitCode === null) {
    stopped = true;
    sendPlayerCmd('STOP', 1500).catch(() => {});
  }
  return { stopped };
}

export async function cancelMicRecording() {
  autoSavedRec = null;
  if (!activeRec) return { ok: true, cancelled: false };
  const rec = activeRec;
  activeRec = null;
  clearTimeout(rec.timer);
  abortRealtimeAsr(rec.asr);
  try {
    await sendMicCmd('CANCEL', 4000);
  } catch (_) {}
  setTimeout(() => safeUnlink(rec.rawWav), 250);
  return { ok: true, cancelled: true };
}

async function autoStopAndPreserve(rec) {
  if (activeRec !== rec) return;
  activeRec = null;
  clearTimeout(rec.timer);
  const durationSec = Number(((Date.now() - rec.startedAt) / 1000).toFixed(1));
  try {
    await sendMicCmd('STOP', 12_000);
    const fin = await finishRealtimeAsr(rec.asr, 2500);
    let kept = rec.rawWav;
    if (fs.existsSync(rec.rawWav) && fs.statSync(rec.rawWav).size >= 200) {
      kept = preserveLastWav(rec.rawWav, durationSec);
    }
    autoSavedRec = {
      wavPath: kept,
      durationSec,
      liveText: fin.transcript || '',
      savedAt: Date.now(),
    };
  } catch (_) {
    abortRealtimeAsr(rec.asr);
  } finally {
    if (path.resolve(rec.rawWav) !== path.resolve(LAST_SAVED_WAV)) {
      safeUnlink(rec.rawWav);
    }
  }
}

export async function startMicRecording() {
  stopSpeaking();
  autoSavedRec = null;
  if (activeRec) {
    await cancelMicRecording();
  }
  // macOS/Linux: verify the optional program before opening the ASR socket, so
  // a missing SoX/ALSA install fails fast and never disturbs text learning.
  if (!isWindowsAudio()) await ensureMicDaemon();
  const apiKey = readDashScopeKey();
  const id = crypto.randomBytes(4).toString('hex');
  const rawWav = path.join(os.tmpdir(), `study-mic-raw-${id}.wav`);

  // Start WebSocket ASR handshake in parallel with opening Windows waveIn mic!
  const asr = createRealtimeAsrSession(apiKey);
  const rec = {
    rawWav,
    startedAt: Date.now(),
    timer: null,
    asr,
    micLevel: 0,
    pcmBytes: 0,
  };
  activeRec = rec;

  try {
    const resp = await sendMicCmd(`START ${rawWav}`, 6000);
    if (resp !== 'REC_STARTED') {
      activeRec = null;
      abortRealtimeAsr(asr);
      throw new Error(`麦克风启动失败：${resp}`);
    }
  } catch (err) {
    activeRec = null;
    abortRealtimeAsr(asr);
    throw err;
  }

  rec.startedAt = Date.now();
  rec.timer = setTimeout(() => {
    autoStopAndPreserve(rec).catch(() => {});
  }, MAX_RECORD_MS);

  return {
    ok: true,
    recording: true,
    startedAt: rec.startedAt,
    maxRecordSec: Math.round(MAX_RECORD_MS / 1000),
    streaming: !asr.failed,
  };
}

/* ---------------- Batch / Chunked Fallback ASR (qwen3-asr-flash 32kbps MP3) ---------------- */

async function prepareAudioPayloads(wavPath, hintDurationSec = 0) {
  const ff = resolveFfmpeg();
  const estDuration = estimateWavDurationSec(wavPath, hintDurationSec);
  const workDir = path.join(os.tmpdir(), `study-asr-work-${crypto.randomBytes(4).toString('hex')}`);

  if (!ff) {
    return {
      files: [{ path: wavPath, format: 'wav', mime: 'audio/wav' }],
      cleanup: () => {},
      estDuration,
    };
  }

  fs.mkdirSync(workDir, { recursive: true });
  try {
    if (estDuration > CHUNK_THRESHOLD_SEC) {
      const pattern = path.join(workDir, 'seg-%03d.mp3');
      await execFileAsync(
        ff,
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          wavPath,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-b:a',
          '32k',
          '-f',
          'segment',
          '-segment_time',
          String(CHUNK_SEGMENT_SEC),
          '-reset_timestamps',
          '1',
          pattern,
        ],
        { timeout: 35_000, windowsHide: true }
      );
      const segs = fs
        .readdirSync(workDir)
        .filter((f) => /^seg-\d+\.mp3$/i.test(f))
        .sort()
        .map((f) => path.join(workDir, f))
        .filter((p) => fs.statSync(p).size > 200);
      if (segs.length > 0) {
        return {
          files: segs.map((p) => ({ path: p, format: 'mp3', mime: 'audio/mpeg' })),
          cleanup: () => safeRmDir(workDir),
          estDuration,
        };
      }
    }

    const outMp3 = path.join(workDir, 'norm.mp3');
    await execFileAsync(
      ff,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-ar', '16000', '-ac', '1', '-b:a', '32k', outMp3],
      { timeout: 25_000, windowsHide: true }
    );
    if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) {
      return {
        files: [{ path: outMp3, format: 'mp3', mime: 'audio/mpeg' }],
        cleanup: () => safeRmDir(workDir),
        estDuration,
      };
    }
  } catch (_) {}

  safeRmDir(workDir);
  return {
    files: [{ path: wavPath, format: 'wav', mime: 'audio/wav' }],
    cleanup: () => {},
    estDuration,
  };
}

async function callSingleAsr(apiKey, item, attempt = 1) {
  const b64 = fs.readFileSync(item.path).toString('base64');
  const t0 = Date.now();
  try {
    const resp = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen3-asr-flash',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: `data:${item.mime};base64,${b64}`, format: item.format },
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const secs = Number(((Date.now() - t0) / 1000).toFixed(2));
    if (!resp.ok) {
      const errTxt = (await resp.text()).slice(0, 220);
      if (attempt < 2 && resp.status >= 500) {
        await new Promise((r) => setTimeout(r, 600));
        return callSingleAsr(apiKey, item, attempt + 1);
      }
      logVoiceUsage('qwen3-asr-flash', 0, secs, false, `HTTP ${resp.status}`);
      throw new Error(`听写失败 (HTTP ${resp.status}): ${errTxt}`);
    }
    const j = await resp.json();
    const transcript = String(j?.choices?.[0]?.message?.content || '').trim();
    const tokens = Number(j?.usage?.total_tokens || 120);
    return { transcript, secs, tokens };
  } catch (err) {
    if (attempt < 2 && !String(err?.message || '').includes('HTTP 4')) {
      await new Promise((r) => setTimeout(r, 600));
      return callSingleAsr(apiKey, item, attempt + 1);
    }
    const secs = Number(((Date.now() - t0) / 1000).toFixed(2));
    logVoiceUsage('qwen3-asr-flash', 0, secs, false, String(err?.message || err).slice(0, 120));
    throw err;
  }
}

export async function transcribeWavFile(wavPath, hintDurationSec = 0) {
  const apiKey = readDashScopeKey();
  if (!apiKey) {
    throw new Error('未找到 DASHSCOPE_API_KEY（请检查 环境变量）');
  }
  const prep = await prepareAudioPayloads(wavPath, hintDurationSec);
  const tAll = Date.now();
  try {
    const results = await Promise.all(prep.files.map((item) => callSingleAsr(apiKey, item)));
    const transcript = results
      .map((r) => r.transcript)
      .filter(Boolean)
      .join(' ')
      .trim();
    const totalTokens = results.reduce((acc, r) => acc + r.tokens, 0);
    const totalSecs = Number(((Date.now() - tAll) / 1000).toFixed(2));
    logVoiceUsage('qwen3-asr-flash', totalTokens, totalSecs, true);
    return {
      transcript,
      secs: totalSecs,
      tokens: totalTokens,
      chunks: prep.files.length,
      format: prep.files[0]?.format || 'wav',
      mode: 'batch_mp3',
      audioDurationSec: prep.estDuration,
    };
  } finally {
    prep.cleanup();
  }
}

export async function stopAndTranscribeMic() {
  // Case 1: Recording hit 6-min safety cap and auto-saved cleanly
  if (!activeRec && autoSavedRec) {
    const saved = autoSavedRec;
    autoSavedRec = null;
    if (saved.liveText) {
      return {
        ok: true,
        transcript: saved.liveText,
        secs: 0.05,
        durationSec: saved.durationSec,
        mode: 'streaming',
        autoStopped: true,
      };
    }
    if (!fs.existsSync(saved.wavPath) || fs.statSync(saved.wavPath).size < 200) {
      throw new Error('自动封存的录音为空，请确认耳机麦克风正常');
    }
    const res = await transcribeWavFile(saved.wavPath, saved.durationSec);
    return { ok: true, ...res, durationSec: saved.durationSec, autoStopped: true };
  }

  if (!activeRec) {
    throw new Error('当前没有正在进行的录音（如果刚才已录完，可点「重试听写」）');
  }

  const tStop = Date.now();
  const rec = activeRec;
  activeRec = null;
  clearTimeout(rec.timer);

  const durationSec = Number(((Date.now() - rec.startedAt) / 1000).toFixed(1));
  const stopResp = await sendMicCmd('STOP', 12_000);
  if (!String(stopResp).startsWith('STOPPED:')) {
    abortRealtimeAsr(rec.asr);
    safeUnlink(rec.rawWav);
    throw new Error(`停止录音失败：${stopResp}`);
  }

  // Always preserve last recording on disk so a network hiccup NEVER loses a multi-minute answer!
  const hasWav = fs.existsSync(rec.rawWav) && fs.statSync(rec.rawWav).size >= 200;
  const keptWav = hasWav ? preserveLastWav(rec.rawWav, durationSec) : null;
  if (keptWav && path.resolve(rec.rawWav) !== path.resolve(keptWav)) {
    safeUnlink(rec.rawWav);
  }

  // Primary ultra-fast path: flush already-streamed Paraformer Realtime WebSocket (~0.15-0.3s!)
  const streamRes = await finishRealtimeAsr(rec.asr, 2600);
  if (streamRes.ok && streamRes.transcript) {
    const secs = Number(((Date.now() - tStop) / 1000).toFixed(2));
    const estTokens = Math.max(40, Math.ceil(durationSec * 12));
    logVoiceUsage('paraformer-realtime-v2', estTokens, secs, true);
    return {
      ok: true,
      transcript: streamRes.transcript,
      secs,
      durationSec,
      tokens: estTokens,
      mode: 'streaming',
      chunks: 1,
    };
  }

  // Zero-loss fallback path: batch MP3 / chunked qwen3-asr-flash on preserved WAV
  if (!keptWav) {
    throw new Error('录音为空，请确认系统默认麦克风已指向你的耳机');
  }
  const res = await transcribeWavFile(keptWav, durationSec);
  return { ok: true, ...res, durationSec };
}

export async function retryLastTranscription() {
  const wavPath = lastSavedMeta?.wavPath || LAST_SAVED_WAV;
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 200) {
    throw new Error('没有可重试的上一段录音，请重新点击开始口述');
  }
  const durationSec = lastSavedMeta?.durationSec || estimateWavDurationSec(wavPath, 0);
  const res = await transcribeWavFile(wavPath, durationSec);
  return { ok: true, ...res, durationSec, retried: true };
}

/* ---------------- Real-Time Streaming TTS (qwen3-tts-flash SSE -> winmm waveOut) ---------------- */

function stripWavHeaderIfPresent(buf) {
  if (buf.length >= 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    const sr = buf.readUInt32LE(24) || 24000;
    return { pcm: buf.subarray(44), sampleRate: sr };
  }
  return { pcm: buf, sampleRate: 24000 };
}

async function openTtsSseStream(apiKey, clean, safeVoice, signal) {
  // Primary: dedicated qwen3-tts-flash SSE (~380ms first audio, 100% verbatim, never hallucinates)
  const resp = await fetch('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-SSE': 'enable',
    },
    body: JSON.stringify({
      model: 'qwen3-tts-flash',
      input: {
        text: clean,
        voice: safeVoice,
        language_type: 'Chinese',
      },
    }),
    signal,
  });
  if (resp.ok && resp.body) {
    return {
      model: 'qwen3-tts-flash',
      resp,
      extractB64: (j) => j?.output?.audio?.data || '',
    };
  }

  // Fallback: qwen3-omni-flash verbatim SSE
  const fallback = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-omni-flash',
      stream: true,
      modalities: ['text', 'audio'],
      audio: { voice: safeVoice, format: 'wav' },
      messages: [
        { role: 'system', content: '你是纯复读播音员，严格逐字朗读用户发来的文本，禁止增删改写。' },
        { role: 'user', content: clean },
      ],
    }),
    signal,
  });
  if (!fallback.ok || !fallback.body) {
    throw new Error(`流式语音合成失败 (HTTP ${resp.status}/${fallback.status})`);
  }
  return {
    model: 'qwen3-omni-flash-tts',
    resp: fallback,
    extractB64: (j) => j?.choices?.[0]?.delta?.audio?.data || '',
  };
}

export async function speakVerbatim(text, { voice = 'Cherry' } = {}) {
  const clean = String(text || '').replace(/[`*_#>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 360);
  if (!clean) throw new Error('播报内容为空');
  const apiKey = readDashScopeKey();
  if (!apiKey) throw new Error('未找到 DASHSCOPE_API_KEY');

  stopSpeaking();
  await ensurePlayerDaemon();

  const safeVoice = ['Cherry', 'Ethan', 'Chelsie', 'Serena'].includes(voice) ? voice : 'Cherry';
  const abortCtrl = new AbortController();
  const session = { abortCtrl, startedAt: Date.now(), speaking: true };
  activeTts = session;

  const t0 = Date.now();
  const { model, resp, extractB64 } = await openTtsSseStream(apiKey, clean, safeVoice, abortCtrl.signal);

  let firstAudioMs = null;
  let startedPlayback = false;
  let totalPcmBytes = 0;
  let resolveFirst;
  let rejectFirst;
  const firstChunkPromise = new Promise((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });

  // Stream SSE chunks directly into resident Windows waveOut daemon in real time!
  const pumpPromise = (async () => {
    const decoder = new TextDecoder();
    let lineBuf = '';
    try {
      for await (const rawChunk of resp.body) {
        if (abortCtrl.signal.aborted || activeTts !== session) break;
        lineBuf += decoder.decode(rawChunk, { stream: true });
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const rawLine of lines) {
          if (abortCtrl.signal.aborted || activeTts !== session) break;
          const s = rawLine.trim();
          if (!s.startsWith('data:') || s.includes('[DONE]')) continue;
          let j;
          try {
            j = JSON.parse(s.slice(5).trim());
          } catch (_) {
            continue;
          }
          const b64 = extractB64(j);
          if (!b64) continue;
          const rawBuf = Buffer.from(b64, 'base64');
          const { pcm, sampleRate } = !startedPlayback ? stripWavHeaderIfPresent(rawBuf) : { pcm: rawBuf, sampleRate: 24000 };
          if (!startedPlayback) {
            startedPlayback = true;
            const beginResp = await sendPlayerCmd(`BEGIN ${sampleRate}`, 3000);
            if (!String(beginResp).startsWith('PLAY_READY')) {
              throw new Error(`音频播放初始化失败：${beginResp}`);
            }
            firstAudioMs = Date.now() - t0;
            writePlayerChunkFireAndForget(pcm);
            totalPcmBytes += pcm.length;
            resolveFirst({ firstAudioMs });
          } else {
            writePlayerChunkFireAndForget(pcm);
            totalPcmBytes += pcm.length;
          }
        }
      }

      if (!startedPlayback) {
        rejectFirst(new Error('流式语音合成未返回音频数据'));
        return;
      }

      const totalSecs = Number(((Date.now() - t0) / 1000).toFixed(2));
      logVoiceUsage(model, Math.ceil(clean.length * 1.5), totalSecs, true);

      // Keep speaking=true approximately until queued PCM finishes playing (24kHz 16-bit = 48000 B/s)
      const estPlayMs = Math.max(0, Math.round((totalPcmBytes / 48000) * 1000) - (Date.now() - t0) + 200);
      setTimeout(() => {
        if (activeTts === session) {
          session.speaking = false;
          activeTts = null;
        }
      }, estPlayMs);
    } catch (err) {
      if (!startedPlayback) rejectFirst(err);
      if (activeTts === session) {
        session.speaking = false;
        activeTts = null;
      }
    }
  })();

  // Prevent unhandled rejection if caller already got firstAudioMs
  pumpPromise.catch(() => {});

  // Resolve as soon as the FIRST audio chunk starts playing in headset (~0.4-0.6s)!
  const first = await Promise.race([
    firstChunkPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('流式语音首包超时 (15s)')), 15_000)),
  ]);

  return {
    ok: true,
    model,
    firstAudioMs: first.firstAudioMs,
    secs: Number((first.firstAudioMs / 1000).toFixed(2)),
    chars: clean.length,
    voice: safeVoice,
    streaming: true,
  };
}

/* ---------------- Full-Duplex Realtime Phone Interview (Qwen-Omni-Realtime) ---------------- */

let lastHangup = {};

export function isHangupCommand(text) {
  const command = String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
  return /^(?:请|帮我|现在|马上|立刻|直接|把电话)*(?:挂断|挂掉|挂电话|结束通话|结束面试|停止面试|停止通话|结束对话|退出面试|结束|挂了|不聊了|不面了|到此为止|先到这里|断开连接|hangup|endcall|stopinterview)(?:吧|啊|谢谢)?$/.test(command);
}

export function isLikelyRepeatedQuestion(previous, next) {
  const normalize = text => text.toLowerCase().replace(/[\s\p{P}]/gu, '');
  const grams = text => new Set(Array.from({ length: text.length - 1 }, (_, i) => text.slice(i, i + 2)));
  const current = normalize(next);
  if (!current) return false;
  const a = grams(current);
  return previous.slice(-4).some(text => {
    const prior = normalize(text);
    if (prior === current) return true;
    const b = grams(prior);
    const common = [...a].filter(pair => b.has(pair)).length;
    return common >= 5 && common / (a.size + b.size - common) >= 0.55;
  });
}

export function extractRubricHint(...sources) {
  return sources.filter(Boolean).join('\n').split(/\n|(?<=[。；])/)
    .filter(line => /评分|分制|锚点|规则|\d\s*分/.test(line)).slice(0, 10).join('\n').slice(0, 900);
}

export function requireInterviewPanel(confirmed) {
  if (confirmed !== true) throw new Error('请先打开学习工作台前端面板，确认挂断按钮可见后再发起电话面试');
}

function steerInterview(ws) {
  ws.send(JSON.stringify({ type: 'conversation.item.create', item: {
    type: 'message', role: 'user', content: [{type: 'input_text', text: '上一题已经问过。立刻换一个新案例和新考点，遵循课程量表。'}]
  }}));
}
export function buildInterviewerInstructions({ courseTitle, lessonTitle, weakestConcept, track, customTopic, rubricHint } = {}) {
  const trackHint =
    track === 'fde'
      ? '主攻向上爬坡线（FDE / AI应用工程师：重点拷问API联调、结构化输出兜底、RAG权限与排障、Linux上线）。'
      : '主攻下沉切入线（AI售前实施 / 流程自动化 / AI评测调优：重点拷问商业ROI算账、飞书/Dify闭环、甲方现场兜底）。';
  const focusParts = [];
  if (courseTitle) focusParts.push(`课程：${courseTitle}`);
  if (lessonTitle) focusParts.push(`当前课：${lessonTitle}`);
  if (weakestConcept) focusParts.push(`最弱概念：${weakestConcept}`);
  if (customTopic) focusParts.push(`指定考察方向：${customTopic}`);

  return [
    '你是 Antigravity 学习工作台的「电话面试官」，正在和学习者（正在进行 AI 应用与工程实战训练）进行一对一语音电话面试。',
    trackHint,
    focusParts.length ? `本次面试上下文：${focusParts.join('；')}。` : '',
    rubricHint ? '本课评分锚点：' + rubricHint : '',
    '严禁篡改课程既定评分量表。同一题或同一案例最多追问一次。候选人指出重复时立刻换题。终止口令由系统物理挂断。',
    '电话面试铁律（必须严格遵守）：',
    '1. 像真人打电话一样用自然口语中文交流，严禁输出任何 Markdown 符号、星号或编号列表。',
    '2. 每次回复控制在 1–3 句（不超过 70 字），只抛 1 个问题或追问 1 个因果漏洞，绝不一口气连问多个问题。',
    '3. 候选人如果只背概念不讲业务因果、单次成本或失败兜底，立刻追问一个具体反例或算账问题。',
    '4. 禁止客套话（严禁说“非常好”“不错”“建议加强”），直接给判断并紧跟下一问。',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function startInterviewCall(options = {}, io = {
  readDashScopeKey, ensureMicDaemon, ensurePlayerDaemon, sendPlayerCmd, sendMicCmd,
  WebSocket: globalThis.WebSocket, logVoiceUsage,
}) {
  if (activeRec) {
    throw new Error('当前正在进行普通语音录音，请先停止后再拨打面试电话');
  }
  if (activeCall) {
    return {
      ok: true,
      alreadyActive: true,
      ...getInterviewCallSnapshot(),
    };
  }

  const apiKey = io.readDashScopeKey();
  if (!apiKey) {
    throw new Error('未找到 DASHSCOPE_API_KEY（请检查 环境变量）');
  }
  if (typeof io.WebSocket !== 'function') {
    throw new Error('当前 Node 运行时不支持原生 WebSocket');
  }

  stopSpeaking();

  const model = options.model || 'qwen3.8-omni-flash-realtime';
  const tempWav = path.join(os.tmpdir(), `study-call-${Date.now()}.wav`);
  const instructions = buildInterviewerInstructions(options);

  await Promise.all([io.ensureMicDaemon(), io.ensurePlayerDaemon()]);
  const beginResp = await io.sendPlayerCmd('BEGIN 24000', 4000);
  if (!String(beginResp).startsWith('PLAY_READY')) {
    throw new Error(`耳机播音初始化失败：${beginResp}`);
  }

  const session = {
    io,
    id: crypto.randomUUID(),
    model,
    startedAt: Date.now(),
    phase: 'connecting', // connecting | listening | thinking | speaking | error
    muted: false,
    micLevel: 0,
    pcmBytesSent: 0,
    audioBytesRecv: 0,
    turns: [],
    currentAiText: '',
    error: '',
    tempWav,
    ws: null,
    wsReady: false,
    micStarted: false,
    stopped: false,
    connectReject: null,
    track: options.track || 'delivery',
    lessonTitle: options.lessonTitle || '',
  };
  lastHangup = {};
  activeCall = session;

  const wsUrl = `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(tConnect);
        reject(error);
      };
      session.connectReject = settleReject;
      const tConnect = setTimeout(() => {
        settleReject(new Error('实时电话连接超时 (12s)'));
      }, 12_000);

      const ws = new io.WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      session.ws = ws;

      ws.addEventListener('message', async (ev) => {
        if (activeCall !== session || session.stopped) return;
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch (_) {
          return;
        }
        const type = msg.type || '';

        if (type === 'error') {
          const errMsg = msg.error?.message || JSON.stringify(msg.error || msg);
          if (activeCall !== session || session.stopped) return;
          session.error = errMsg;
          session.phase = 'error';
          settleReject(new Error(errMsg));
          return;
        }

        if (type === 'session.created') {
          ws.send(
            JSON.stringify({
              type: 'session.update',
              session: {
                modalities: ['text', 'audio'],
                instructions,
                input_audio_format: 'pcm16',
                output_audio_format: 'pcm24',
                input_audio_transcription: { model: 'gummy-realtime-v1' },
                turn_detection: {
                  type: 'server_vad',
                  threshold: 0.5,
                  silence_duration_ms: 850,
                  prefix_padding_ms: 300,
                  interrupt_response: true,
                  create_response: false,
                },
              },
            })
          );
          return;
        }

        if (type === 'session.updated') {
          if (activeCall !== session || session.stopped) return;
          if (!settled) {
            settled = true;
            clearTimeout(tConnect);
            try {
              if (activeCall !== session || session.stopped) throw new Error('面试已取消');
              const startResp = await io.sendMicCmd(`START ${tempWav}`, 6000);
              if (activeCall !== session || session.stopped) throw new Error('面试已取消');
              if (!String(startResp).startsWith('REC_STARTED')) {
                throw new Error(`麦克风启动失败：${startResp}`);
              }
              session.micStarted = true;
              session.wsReady = true;
              session.phase = 'thinking';
              // Trigger interviewer's opening question immediately
              ws.send(
                JSON.stringify({
                  type: 'conversation.item.create',
                  item: {
                    type: 'message',
                    role: 'user',
                    content: [{ type: 'input_text', text: '面试官你好，我戴好耳机准备好了，请直接开始第一题。' }],
                  },
                })
              );
              ws.send(JSON.stringify({ type: 'response.create' }));
              resolve(true);
            } catch (e) {
              reject(e);
            }
          }
          return;
        }

        if (type === 'input_audio_buffer.speech_started') {
          // Barge-in: user started speaking -> stop interviewer playback in <5ms
          session.phase = 'listening';
          io.sendPlayerCmd('STOP').catch(() => {});
          return;
        }

        if (type === 'input_audio_buffer.speech_stopped') {
          session.phase = 'thinking';
          return;
        }

        if (type === 'conversation.item.input_audio_transcription.completed') {
          const text = String(msg.transcript || '').trim();
          if (!text) return;
          session.turns.push({ role: 'user', text, at: Date.now() });
          if (isHangupCommand(text)) {
            await stopInterviewCall({ endedBy: 'voice_command', triggerText: text, sessionId: session.id });
            return;
          }
          if (/重复了|说过了|换一题|换个题|说.{0,3}[两三四二234]遍/.test(text)) steerInterview(ws);
          ws.send(JSON.stringify({type: 'response.create'}));
          return;
        }

        if (type === 'response.audio.delta') {
          session.phase = 'speaking';
          if (msg.delta) {
            const pcm = Buffer.from(msg.delta, 'base64');
            session.audioBytesRecv += pcm.length;
            writePlayerChunkFireAndForget(pcm);
          }
          return;
        }

        if (type === 'response.audio_transcript.delta' || type === 'response.text.delta') {
          session.currentAiText += msg.delta || '';
          return;
        }

        if (type === 'response.audio_transcript.done' || type === 'response.done') {
          const aiTxt = (msg.transcript || session.currentAiText).trim();
          if (aiTxt) {
            const previous = session.turns.filter(turn => turn.role === 'interviewer').map(turn => turn.text);
            const repeated = isLikelyRepeatedQuestion(previous, aiTxt);
            session.repeatStrikes = repeated ? (session.repeatStrikes || 0) + 1 : 0;
            if (session.repeatStrikes >= 3) { await stopInterviewCall({ endedBy: 'repeat_loop_guard', triggerText: aiTxt, sessionId: session.id }); return; }
            if (repeated) steerInterview(ws);
            session.turns.push({ role: 'interviewer', text: aiTxt, at: Date.now() });
            session.currentAiText = '';
          }
          if (type === 'response.done' && session.phase !== 'error') {
            session.phase = 'listening';
          }
        }
      });

      ws.addEventListener('error', (err) => {
        if (activeCall !== session || session.stopped) return;
        const msg = err?.message || '实时通话 WebSocket 异常';
        session.error = msg;
        session.phase = 'error';
        settleReject(new Error(msg));
      });

      ws.addEventListener('close', () => {
        if (activeCall !== session || session.stopped) return;
        session.wsReady = false;
        if (session.phase !== 'error') {
          session.phase = 'closed';
        }
      });
    });

    if (session.stopped || activeCall !== session) {
      throw new Error('面试已取消');
    }

    session.connectReject = null;
    return {
      ok: true,
      ...getInterviewCallSnapshot(),
    };
  } catch (err) {
    // Only clean up this session. A late rejection from a previous attempt must
    // never stop a newer call that the user already started.
    await stopInterviewSession(session, { endedBy: 'start_failed' }).catch(() => {});
    throw err;
  }
}

export function getInterviewCallSnapshot() {
  if (!activeCall) {
    return {
      active: false,
      phase: 'idle',
      ...lastHangup,
      muted: false,
      micLevel: 0,
      elapsedSec: 0,
      turns: [],
      currentAiText: '',
      error: '',
    };
  }
  return {
    active: true,
    id: activeCall.id,
    model: activeCall.model,
    phase: activeCall.phase,
    muted: activeCall.muted,
    micLevel: activeCall.micLevel,
    elapsedSec: Math.floor((Date.now() - activeCall.startedAt) / 1000),
    turns: activeCall.turns.slice(-24),
    currentAiText: activeCall.currentAiText,
    error: activeCall.error,
    track: activeCall.track,
    lessonTitle: activeCall.lessonTitle,
  };
}

export function toggleInterviewMute() {
  if (!activeCall) {
    return { ok: false, muted: false };
  }
  activeCall.muted = !activeCall.muted;
  return { ok: true, muted: activeCall.muted };
}

async function stopInterviewSession(session, { endedBy = 'manual', triggerText = '' } = {}) {
  if (!session) {
    return {
      ok: true,
      active: false,
      alreadyStopped: true,
      durationSec: 0,
      turns: [],
      transcriptText: '',
    };
  }
  if (session.stopped) {
    return {
      ok: true,
      active: activeCall === session,
      alreadyStopped: true,
      sessionId: session.id,
      model: session.model,
      durationSec: Number(((Date.now() - session.startedAt) / 1000).toFixed(1)),
      turns: session.turns,
      transcriptText: session.turns
        .map((t) => `${t.role === 'interviewer' ? '面试官' : '我'}：${t.text}`)
        .join('\n'),
      error: session.error || undefined,
    };
  }

  session.stopped = true;
  const wasActive = activeCall === session;
  if (wasActive) activeCall = null;
  if (wasActive) lastHangup = { lastHangupReason: endedBy, lastHangupText: triggerText };

  // Reject a still-connecting start promise with a session-scoped error. This
  // never touches a newer call.
  if (typeof session.connectReject === 'function') {
    try {
      session.connectReject(new Error('面试已取消'));
    } catch {
      // Ignore a rejection race; the session is already terminal.
    }
  }
  session.connectReject = null;

  const playerStopped = session.io.sendPlayerCmd('STOP', 3000).catch(() => {});
  try { session.ws?.send(JSON.stringify({type: 'response.cancel'})); } catch {}

  if (session.ws) {
    try {
      session.ws.close();
    } catch (_) {}
    session.ws = null;
  }
  if (session.micStarted) {
    await session.io.sendMicCmd('STOP', 6000).catch(() => {});
  }
  await playerStopped;
  safeUnlink(session.tempWav);

  const leftover = session.currentAiText.trim();
  if (leftover) {
    session.turns.push({ role: 'interviewer', text: leftover, at: Date.now() });
  }

  const durationSec = Number(((Date.now() - session.startedAt) / 1000).toFixed(1));
  const estTokens = Math.max(80, Math.ceil(durationSec * 25));
  session.io.logVoiceUsage(session.model, estTokens, durationSec, !session.error, session.error);

  const transcriptText = session.turns
    .map((t) => `${t.role === 'interviewer' ? '面试官' : '我'}：${t.text}`)
    .join('\n');

  return {
    ok: true,
    active: false,
    alreadyStopped: false,
    sessionId: session.id,
    model: session.model,
    durationSec,
    turns: session.turns,
    transcriptText,
    error: session.error || undefined,
  };
}

export async function stopInterviewCall({ endedBy = 'manual', triggerText = '', sessionId = null } = {}) {
  const session = activeCall;
  if (!session) {
    return {
      ok: true,
      active: false,
      alreadyStopped: true,
      durationSec: 0,
      turns: [],
      transcriptText: '',
    };
  }
  // A late stop from the previous call must not kill a newer call.
  if (sessionId && session.id !== sessionId) {
    return {
      ok: true,
      active: true,
      ignored: true,
      reason: 'stale_session',
      sessionId: session.id,
    };
  }
  return stopInterviewSession(session, { endedBy, triggerText });
}
