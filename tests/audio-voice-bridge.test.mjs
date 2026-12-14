import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  __resetAudioForTests,
  __setAudioForTests,
  cancelMicRecording,
  ensureMicDaemon,
  ensurePlayerDaemon,
  getVoiceStatus,
  pollLiveTranscript,
  sendMicCmd,
  sendPlayerCmd,
  startInterviewCall,
  startMicRecording,
  stopInterviewCall,
  stopSpeaking,
  warmUpMicDaemon,
} from '../server/voice-bridge.mjs';
import { createPosixAudioBackend } from '../server/audio-posix.mjs';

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

function makeHarness() {
  const spawned = [];
  const spawnFn = (command, args, options) => {
    const child = makeFakeChild();
    spawned.push({ child, command, args: [...args], options });
    return child;
  };
  const whichFn = (command) => `/fake/${command}`;
  const factory = ({ platform, onPcmLine }) => createPosixAudioBackend({
    platform,
    env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'alsa' },
    spawnFn,
    whichFn,
    onPcmLine,
    startupGraceMs: 5,
    startupTimeoutMs: 250,
    killGraceMs: 40,
  });
  return { spawned, factory };
}

function findEntry(spawned, commandPart) {
  return spawned.find((entry) => entry.command.endsWith(commandPart));
}

function pcmTone(bytes, amplitude = 1600) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i + 1 < buf.length; i += 2) buf.writeInt16LE(amplitude, i);
  return buf;
}

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('missing audio program leaves voice status and text fallbacks responsive', async () => {
  __setAudioForTests({
    platform: 'linux',
    factory: ({ platform, onPcmLine }) => createPosixAudioBackend({
      platform,
      env: { PATH: '/fake', STUDY_AUDIO_BACKEND: 'sox' },
      spawnFn: () => { throw new Error('must not spawn'); },
      whichFn: () => null,
      onPcmLine,
    }),
  });
  const key = process.env.DASHSCOPE_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  try {
    warmUpMicDaemon();
    await assert.rejects(ensureMicDaemon(), /未找到 SoX/);
    await assert.rejects(startMicRecording(), /未找到 SoX/);
    assert.equal(getVoiceStatus().recording, false);
    assert.equal(pollLiveTranscript().streamState, 'idle');
    assert.deepEqual(stopSpeaking(), { stopped: false });
  } finally {
    __resetAudioForTests();
    restoreEnv('DASHSCOPE_API_KEY', key);
  }
});

test('public recording entry points start, meter and cancel a fake POSIX capture', async () => {
  const harness = makeHarness();
  __setAudioForTests({ platform: 'linux', factory: harness.factory });
  const key = process.env.DASHSCOPE_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  try {
    warmUpMicDaemon();
    assert.equal(await ensureMicDaemon(), true);
    assert.equal(await ensurePlayerDaemon(), true);
    assert.equal(harness.spawned.length, 0, 'preflight must not spawn audio processes');

    const started = await startMicRecording();
    assert.equal(started.recording, true);
    assert.equal(harness.spawned.length, 1);
    const capture = harness.spawned[0].child;

    capture.stdout.write(pcmTone(3200));
    await flush();
    assert.ok(pollLiveTranscript().micLevel > 0, 'PCM should reach the live mic meter');
    assert.equal(getVoiceStatus().recording, true);

    const cancelled = await cancelMicRecording();
    assert.deepEqual(cancelled, { ok: true, cancelled: true });
    assert.equal(capture.killed, true);
    assert.equal(getVoiceStatus().recording, false);
    assert.equal(pollLiveTranscript().streamState, 'idle');
  } finally {
    await cancelMicRecording().catch(() => {});
    __resetAudioForTests();
    restoreEnv('DASHSCOPE_API_KEY', key);
  }
});

function makeFakeSocket(sockets) {
  return class FakeSocket extends EventTarget {
    static OPEN = 1;

    static CLOSED = 3;

    constructor() {
      super();
      this.readyState = FakeSocket.OPEN;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.emit({ type: 'session.created' }));
    }

    send(raw) {
      const message = JSON.parse(raw);
      this.sent.push(message);
      if (message.type === 'session.update') {
        queueMicrotask(() => this.emit({ type: 'session.updated' }));
      }
    }

    emit(message) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    }

    close() {
      this.readyState = FakeSocket.CLOSED;
    }
  };
}

test('full-duplex interview starts mic and player, then STOP clears barge-in audio', async () => {
  const harness = makeHarness();
  __setAudioForTests({ platform: 'linux', factory: harness.factory });

  const sockets = [];
  const originalWebSocket = globalThis.WebSocket;
  const FakeSocket = makeFakeSocket(sockets);
  globalThis.WebSocket = FakeSocket;

  try {
    const started = await startInterviewCall({ lessonTitle: 'fixture lesson' }, {
      readDashScopeKey: () => 'fixture-key',
      ensureMicDaemon,
      ensurePlayerDaemon,
      sendPlayerCmd,
      sendMicCmd,
      WebSocket: FakeSocket,
      logVoiceUsage() {},
    });
    assert.equal(started.active, true);
    assert.equal(sockets.length, 1);

    const player = findEntry(harness.spawned, 'aplay');
    const mic = findEntry(harness.spawned, 'arecord');
    assert.ok(player, 'player process should be started');
    assert.ok(mic, 'microphone process should be started');

    // Full-duplex uplink: mic PCM goes into the realtime WebSocket.
    mic.child.stdout.write(pcmTone(3200));
    await flush();
    assert.ok(
      sockets[0].sent.some((message) => message.type === 'input_audio_buffer.append'),
      'microphone PCM should reach the realtime socket'
    );

    // Downlink: TTS PCM is handed to the on-demand player process.
    const downlink = Buffer.alloc(4800, 7);
    sockets[0].emit({ type: 'response.audio.delta', delta: downlink.toString('base64') });
    await flush();
    assert.equal(Buffer.concat(player.child.stdin.writes).length, downlink.length);

    // Barge-in: STOP must kill the player and drop queued audio.
    const writesBeforeStop = Buffer.concat(player.child.stdin.writes).length;
    sockets[0].emit({ type: 'input_audio_buffer.speech_started' });
    await flush();
    assert.equal(player.child.killed, true, 'speech_started should stop the player');
    assert.equal(harness.spawned.length, 2);

    // A late downlink chunk after STOP must not reopen or write to the player.
    sockets[0].emit({ type: 'response.audio.delta', delta: Buffer.alloc(4800, 9).toString('base64') });
    await flush();
    assert.equal(Buffer.concat(player.child.stdin.writes).length, writesBeforeStop);

    const stopped = await stopInterviewCall({ endedBy: 'test' });
    assert.equal(stopped.active, false);
    assert.equal(mic.child.killed, true, 'hanging up should stop the microphone');
    assert.equal(getVoiceStatus().recording, false);
  } finally {
    await stopInterviewCall().catch(() => {});
    await cancelMicRecording().catch(() => {});
    __resetAudioForTests();
    globalThis.WebSocket = originalWebSocket;
  }
});
