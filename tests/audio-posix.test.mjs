import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  createPosixAudioBackend,
  resolvePosixAudioSpec,
} from '../server/audio-posix.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.writes = [];
  child.stdin.on('data', (chunk) => child.stdin.writes.push(Buffer.from(chunk)));
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal = 'SIGTERM') => {
    if (child.killed || child.exitCode !== null) return true;
    child.killed = true;
    child.signalCode = signal;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('close', 0, signal));
    return true;
  };
  queueMicrotask(() => child.emit('spawn'));
  return child;
}

function exitFakeChild(child, { code = 1, stderr = '' } = {}) {
  if (stderr) child.stderr.write(stderr);
  child.exitCode = code;
  child.signalCode = null;
  queueMicrotask(() => child.emit('close', code, null));
}

function makeHarness({
  platform = 'linux',
  env = {},
  available,
  startupGraceMs = 5,
  startupTimeoutMs = 250,
  killGraceMs = 40,
} = {}) {
  const spawned = [];
  const lines = [];
  let lineHandler = (line) => lines.push(line);

  const spawnFn = (command, args, options) => {
    const child = makeFakeChild();
    spawned.push({ child, command, args: [...args], options });
    return child;
  };

  const whichFn = (command) => {
    if (available && !available[command]) return null;
    return `/fake/${command}`;
  };

  const backend = createPosixAudioBackend({
    platform,
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'sox', ...env },
    spawnFn,
    whichFn,
    onPcmLine: (line) => lineHandler(line),
    startupGraceMs,
    startupTimeoutMs,
    killGraceMs,
    now: () => 1_700_000_000_000,
  });

  return {
    backend,
    spawned,
    lines,
    setLineHandler(handler) { lineHandler = handler; },
  };
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'study-audio-test '));
}

function pcmTone(bytes, amplitude = 1200) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i + 1 < buf.length; i += 2) buf.writeInt16LE(amplitude, i);
  return buf;
}

function assertWav(buf, pcm) {
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.toString('ascii', 36, 40), 'data');
  assert.equal(buf.readUInt32LE(4), 36 + pcm.length);
  assert.equal(buf.readUInt32LE(24), 16000);
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.readUInt32LE(40), pcm.length);
  assert.deepEqual(buf.subarray(44), pcm);
}

test('platform spec uses fixed SoX / ALSA arguments without a shell', () => {
  const darwin = resolvePosixAudioSpec({
    platform: 'darwin',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'auto' },
    whichFn: (cmd) => (cmd === 'sox' ? '/fake/sox' : null),
  });
  assert.equal(darwin.ok, true);
  assert.equal(darwin.kind, 'sox');
  assert.deepEqual(darwin.capture.args, [
    '-q', '-d', '-t', 'raw', '-r', '16000', '-e', 'signed-integer', '-b', '16', '-c', '1', '-L', '-',
  ]);
  assert.deepEqual(darwin.player.args(24000), [
    '-q', '-t', 'raw', '-r', '24000', '-e', 'signed-integer', '-b', '16', '-c', '1', '-L', '-', '-d',
  ]);

  const linuxAlsa = resolvePosixAudioSpec({
    platform: 'linux',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'auto' },
    whichFn: (cmd) => `/fake/${cmd}`,
  });
  assert.equal(linuxAlsa.ok, true);
  assert.equal(linuxAlsa.kind, 'alsa');
  assert.deepEqual(linuxAlsa.capture.args, [
    '-q', '-t', 'raw', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-',
  ]);
  assert.deepEqual(linuxAlsa.player.args(24000), [
    '-q', '-t', 'raw', '-f', 'S16_LE', '-r', '24000', '-c', '1', '-',
  ]);

  const linuxSox = resolvePosixAudioSpec({
    platform: 'linux',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'auto' },
    whichFn: (cmd) => (cmd === 'sox' ? '/fake/sox' : null),
  });
  assert.equal(linuxSox.ok, true);
  assert.equal(linuxSox.kind, 'sox');
});

test('platform spec honors forced backends and explains missing programs', () => {
  const forcedSox = resolvePosixAudioSpec({
    platform: 'linux',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'sox' },
    whichFn: (cmd) => `/fake/${cmd}`,
  });
  assert.equal(forcedSox.kind, 'sox');

  const forcedAlsaOnMac = resolvePosixAudioSpec({
    platform: 'darwin',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'alsa' },
    whichFn: (cmd) => `/fake/${cmd}`,
  });
  assert.equal(forcedAlsaOnMac.ok, false);
  assert.equal(forcedAlsaOnMac.code, 'invalid_platform');

  const missingSox = resolvePosixAudioSpec({
    platform: 'linux',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'sox' },
    whichFn: () => null,
  });
  assert.equal(missingSox.ok, false);
  assert.equal(missingSox.code, 'missing_sox');
  assert.match(missingSox.message, /brew install sox|alsa-utils/);
  assert.match(missingSox.message, /文字学习不受影响/);

  const disabled = resolvePosixAudioSpec({
    platform: 'linux',
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'off' },
    whichFn: () => '/fake/sox',
  });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'disabled');
});

test('capture start, stream, stop writes a valid WAV and ignores late PCM', async () => {
  const dir = makeTmpDir();
  const wav = path.join(dir, 'mic recording.wav');
  const harness = makeHarness();
  try {
    assert.equal(await harness.backend.sendMicCmd(`START ${wav}`), 'REC_STARTED');
    assert.equal(harness.spawned.length, 1);
    const entry = harness.spawned[0];
    assert.match(entry.command, /sox$/);
    assert.deepEqual(entry.args, [
      '-q', '-d', '-t', 'raw', '-r', '16000', '-e', 'signed-integer', '-b', '16', '-c', '1', '-L', '-',
    ]);
    assert.equal(entry.options.shell, undefined);
    assert.deepEqual(entry.options.stdio, ['ignore', 'pipe', 'pipe']);

    const pcm = pcmTone(3200);
    entry.child.stdout.write(pcm);
    await flush();

    assert.equal(harness.lines.length, 1);
    const [tag, level, b64] = harness.lines[0].split(':');
    assert.equal(tag, 'PCM');
    assert.ok(Number(level) > 0, `expected non-zero level, got ${level}`);
    assert.deepEqual(Buffer.from(b64, 'base64'), pcm);

    assert.equal(await harness.backend.sendMicCmd('STOP'), 'STOPPED:3200');
    assert.equal(entry.child.killed, true);
    assertWav(fs.readFileSync(wav), pcm);

    entry.child.stdout.write(pcmTone(3200, 9000));
    await flush();
    assert.equal(harness.lines.length, 1, 'late PCM must not reach the ASR handler');
    assert.equal(fs.statSync(wav).size, 44 + pcm.length, 'late PCM must not grow the WAV');
  } finally {
    await harness.backend.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel stops capture, deletes the partial WAV and ignores late PCM', async () => {
  const dir = makeTmpDir();
  const wav = path.join(dir, 'cancel.wav');
  const harness = makeHarness();
  try {
    assert.equal(await harness.backend.sendMicCmd(`START ${wav}`), 'REC_STARTED');
    const entry = harness.spawned[0];
    entry.child.stdout.write(pcmTone(1600));
    await flush();
    assert.ok(fs.existsSync(wav));

    assert.equal(await harness.backend.sendMicCmd('CANCEL'), 'CANCELLED');
    assert.equal(entry.child.killed, true);
    assert.equal(fs.existsSync(wav), false);

    const lineCount = harness.lines.length;
    entry.child.stdout.write(pcmTone(1600, 9000));
    await flush();
    assert.equal(harness.lines.length, lineCount);
    assert.equal(harness.backend.isMicActive(), false);
  } finally {
    await harness.backend.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing capture device rejects start, removes the empty WAV and stays reusable', async () => {
  const dir = makeTmpDir();
  const wav = path.join(dir, 'no-device.wav');
  // Keep the success grace window long so the simulated device failure wins
  // deterministically even when the machine is under load.
  const harness = makeHarness({ startupGraceMs: 1000, startupTimeoutMs: 2000 });
  try {
    const starting = harness.backend.sendMicCmd(`START ${wav}`);
    await flush();
    assert.equal(harness.spawned.length, 1);
    exitFakeChild(harness.spawned[0].child, {
      code: 1,
      stderr: 'arecord: main:123: audio open error: No such file or directory\n',
    });

    await assert.rejects(starting, /录音设备不可用/);
    assert.equal(fs.existsSync(wav), false);
    assert.equal(harness.backend.isMicActive(), false);
    assert.equal(await harness.backend.sendMicCmd('STOP'), 'STOPPED:0');

    // A later retry can start a fresh capture process.  First PCM data marks
    // it ready immediately instead of waiting for the long grace window.
    const restarting = harness.backend.sendMicCmd(`START ${wav}`);
    await flush();
    assert.equal(harness.spawned.length, 2);
    harness.spawned[1].child.stdout.write(pcmTone(320));
    assert.equal(await restarting, 'REC_STARTED');
  } finally {
    await harness.backend.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing capture program fails before spawning anything', async () => {
  const harness = makeHarness({ available: {} });
  try {
    await assert.rejects(harness.backend.ensureMicDaemon(), /未找到 SoX/);
    await assert.rejects(harness.backend.sendMicCmd('START /tmp/nope.wav'), /未找到 SoX/);
    assert.equal(harness.spawned.length, 0);
  } finally {
    await harness.backend.dispose();
  }
});

test('player BEGIN streams chunks, STOP clears the buffer and late chunks are ignored', async () => {
  const harness = makeHarness();
  try {
    assert.equal(await harness.backend.ensurePlayerDaemon(), true);
    assert.equal(harness.spawned.length, 0, 'preflight must not spawn a player');

    assert.equal(await harness.backend.sendPlayerCmd('BEGIN 24000'), 'PLAY_READY');
    assert.equal(harness.spawned.length, 1);
    const entry = harness.spawned[0];
    assert.match(entry.command, /sox$/);
    assert.deepEqual(entry.args, [
      '-q', '-t', 'raw', '-r', '24000', '-e', 'signed-integer', '-b', '16', '-c', '1', '-L', '-', '-d',
    ]);
    assert.deepEqual(entry.options.stdio, ['pipe', 'ignore', 'pipe']);

    assert.equal(harness.backend.writeChunk(Buffer.from([1, 2, 3, 4])), true);
    await flush();
    assert.deepEqual(Buffer.concat(entry.child.stdin.writes), Buffer.from([1, 2, 3, 4]));

    assert.equal(await harness.backend.sendPlayerCmd('STOP'), 'PLAY_STOPPED');
    assert.equal(entry.child.killed, true);
    assert.equal(harness.backend.isPlayerActive(), false);

    assert.equal(harness.backend.writeChunk(Buffer.from([9, 9])), false);
    await flush();
    assert.equal(Buffer.concat(entry.child.stdin.writes).length, 4);

    assert.equal(await harness.backend.sendPlayerCmd('BEGIN 16000'), 'PLAY_READY');
    assert.equal(harness.spawned.length, 2);
    assert.deepEqual(harness.spawned[1].args.slice(0, 5), ['-q', '-t', 'raw', '-r', '16000']);
  } finally {
    await harness.backend.dispose();
  }
});

test('missing playback device rejects BEGIN with a friendly error', async () => {
  // Long enough that the simulated device failure is observed before the
  // "process stayed alive" grace window can report a false PLAY_READY.
  const harness = makeHarness({ startupGraceMs: 1000, startupTimeoutMs: 2000 });
  try {
    const starting = harness.backend.sendPlayerCmd('BEGIN 24000');
    await flush();
    assert.equal(harness.spawned.length, 1);
    exitFakeChild(harness.spawned[0].child, {
      code: 1,
      stderr: 'aplay: main:834: audio open error: No such file or directory\n',
    });

    await assert.rejects(starting, /播放设备不可用/);
    assert.equal(harness.backend.isPlayerActive(), false);
    assert.equal(await harness.backend.sendPlayerCmd('STOP'), 'PLAY_STOPPED');
  } finally {
    await harness.backend.dispose();
  }
});

test('ALSA backend is selected on Linux when both arecord and aplay exist', async () => {
  const harness = makeHarness({
    env: { STUDY_AUDIO_BACKEND: 'auto' },
    available: { arecord: true, aplay: true, sox: true },
  });
  const dir = makeTmpDir();
  try {
    assert.equal(await harness.backend.sendPlayerCmd('BEGIN 24000'), 'PLAY_READY');
    assert.equal(await harness.backend.sendMicCmd(`START ${path.join(dir, 'alsa.wav')}`), 'REC_STARTED');
    assert.match(harness.spawned[0].command, /aplay$/);
    assert.match(harness.spawned[1].command, /arecord$/);
    assert.ok(harness.spawned[0].args.includes('S16_LE'));
    assert.ok(harness.spawned[1].args.includes('S16_LE'));
  } finally {
    await harness.backend.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
