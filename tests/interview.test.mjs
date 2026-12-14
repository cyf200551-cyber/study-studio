import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInterviewerInstructions, extractRubricHint, getInterviewCallSnapshot,
  isHangupCommand, isLikelyRepeatedQuestion, requireInterviewPanel, startInterviewCall,
  stopInterviewCall,
} from '../server/voice-bridge.mjs';

test('hangup requires a complete command', () => {
  for (const text of ['挂断','挂电话','结束通话','结束面试','停止面试','停止通话','结束对话','退出面试','结束','挂了','不聊了','Hang up!','End call','stop interview','请现在挂断吧。']) assert.ok(isHangupCommand(text), text);
  for (const text of ['挂断率怎么算？','不要挂断','结束条件是超时。','请解释结束通话时的指标','when should I end call processing?']) assert.equal(isHangupCommand(text), false, text);
});

test('rubric and one-followup limit reach the instructions', () => {
  const hint = extractRubricHint('本节导言','评分锚点为 1–5 分，1 分表示完全不可用。');
  assert.match(buildInterviewerInstructions({rubricHint:hint}),/1–5 分/);
  assert.match(buildInterviewerInstructions(),/最多追问一次/);
  assert.throws(() => requireInterviewPanel(false), /挂断按钮/);
  assert.throws(() => requireInterviewPanel(), /挂断按钮/);
  requireInterviewPanel(true);
});

const question = '客户要求重新报价时，你会如何评定这次错误的严重性？';
test('recognizes similar questions and distinguishes new topics', () => {
  assert.ok(isLikelyRepeatedQuestion([question], '客户要求重新报价时，你会如何评定这次错误的严重程度？'));
  assert.equal(isLikelyRepeatedQuestion([question], '网络超时重试时怎么防止重复下单？'), false);
});

async function connect() {
  const commands = [];
  const frames = [];
  let socket;
  class Socket extends EventTarget {
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.emit({type:'session.created'}));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      frames.push(msg);
      if (msg.type === 'session.update') queueMicrotask(() => this.emit({type:'session.updated'}));
    }
    emit(msg) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(msg)})); }
    close() { commands.push('socket close'); }
  }
  await startInterviewCall({}, {
    readDashScopeKey: () => 'fixture', ensureMicDaemon: async () => {}, ensurePlayerDaemon: async () => {},
    sendPlayerCmd: async cmd => { commands.push('player '+cmd); return 'PLAY_READY'; },
    sendMicCmd: async cmd => { commands.push('mic '+cmd); return 'REC_STARTED'; },
    WebSocket:Socket, logVoiceUsage() {},
  });
  assert.equal(frames.find(f => f.type === 'session.update').session.turn_detection.create_response,false);
  frames.length = 0;
  return {socket,frames,commands};
}

test('ASR hangup physically stops all IO before any model response', async () => {
  const {socket,frames,commands} = await connect();
  socket.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'挂断。'});
  assert.deepEqual(frames.map(f => f.type), ['response.cancel']);
  for (const cmd of ['socket close','player STOP','mic STOP']) assert.ok(commands.includes(cmd),cmd);
  const snapshot = getInterviewCallSnapshot();
  assert.equal(snapshot.active,false);
  assert.equal(snapshot.lastHangupReason,'voice_command');
  assert.equal(snapshot.lastHangupText,'挂断。');
});

test('repetition complaint steers next reply and three consecutive repeats disconnect', async () => {
  const {socket,frames,commands} = await connect();
  socket.emit({type:'conversation.item.input_audio_transcription.completed',transcript:'这个你说过了，换一题。'});
  assert.deepEqual(frames.map(f => f.type), ['conversation.item.create','response.create']);
  for (let i=0;i<4;i++) socket.emit({type:'response.audio_transcript.done',transcript:question});
  assert.ok(commands.includes('socket close'));
  assert.equal(getInterviewCallSnapshot().lastHangupReason,'repeat_loop_guard');
});

function makeControllableIo({ neverUpdated = false } = {}) {
  const sockets = [];
  const commands = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      this.frames = [];
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => this.emit({ type: 'session.created' }));
    }
    send(raw) {
      const msg = JSON.parse(raw);
      this.frames.push(msg);
      if (msg.type === 'session.update' && !neverUpdated) {
        queueMicrotask(() => this.emit({ type: 'session.updated' }));
      }
    }
    emit(msg) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
    }
    close() { this.closed = true; }
  }
  return {
    readDashScopeKey: () => 'fixture',
    ensureMicDaemon: async () => {},
    ensurePlayerDaemon: async () => {},
    sendPlayerCmd: async (cmd) => { commands.push('player ' + cmd); return 'PLAY_READY'; },
    sendMicCmd: async (cmd) => { commands.push('mic ' + cmd); return 'REC_STARTED'; },
    WebSocket: Socket,
    logVoiceUsage() {},
    sockets,
    commands,
  };
}

test('late events after a cancelled call cannot mutate state or stop a newer call', async () => {
  const io = makeControllableIo();
  await startInterviewCall({}, io);
  const first = getInterviewCallSnapshot();
  const firstSocket = io.sockets[0];
  await stopInterviewCall({ sessionId: first.id });
  const afterStop = JSON.stringify(getInterviewCallSnapshot());
  firstSocket.emit({ type: 'response.audio_transcript.done', transcript: '迟到的面试官问题' });
  firstSocket.emit({ type: 'response.audio.delta', delta: Buffer.from('pcm').toString('base64') });
  firstSocket.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: '挂断' });
  assert.equal(JSON.stringify(getInterviewCallSnapshot()), afterStop);

  await startInterviewCall({}, io);
  const second = getInterviewCallSnapshot();
  assert.notEqual(second.id, first.id);
  const staleStop = await stopInterviewCall({ sessionId: first.id });
  assert.equal(staleStop.ignored, true);
  assert.equal(staleStop.reason, 'stale_session');
  assert.equal(getInterviewCallSnapshot().active, true);
  firstSocket.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: '挂断' });
  assert.equal(getInterviewCallSnapshot().active, true);
  await stopInterviewCall({ sessionId: second.id });
  assert.equal(getInterviewCallSnapshot().active, false);
});

test('cancelling while connecting rejects promptly and leaves no active call', async () => {
  const io = makeControllableIo({ neverUpdated: true });
  const pending = startInterviewCall({}, io);
  const observed = pending.then(() => null, (error) => error);
  for (let i = 0; i < 200 && io.sockets.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const snapshot = getInterviewCallSnapshot();
  assert.equal(snapshot.active, true);
  const stopped = await stopInterviewCall({ sessionId: snapshot.id });
  assert.equal(stopped.ok, true);
  const error = await observed;
  assert.ok(error instanceof Error);
  assert.match(error.message, /取消/);
  assert.equal(getInterviewCallSnapshot().active, false);
});
