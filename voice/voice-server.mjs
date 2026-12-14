#!/usr/bin/env node
/**
 * Study Studio — Local Voice Companion Server ("🎧 费曼口述考官")
 *
 * Security & Architecture:
 * - Binds strictly to 127.0.0.1 (never exposed to LAN).
 * - Zero external dependencies (Node 20+ built-ins + StudyStore/engine.mjs).
 * - Reads DASHSCOPE_API_KEY strictly in-memory from 环境变量.
 * - Pipeline:
 *     1) qwen3-asr-flash (~460ms): transcribes learner's raw spoken reasoning.
 *     2) qwen3-omni-flash (~770ms): streams structured text critique + 24kHz PCM voice
 *        over SSE (`text/event-stream`) with zero-gap audio chunks.
 *     3) Direct BKT/XP/FSRS writeback to study-studio state.json.
 *     4) Logs token spend into STUDY_WORKSPACE/runs/ for the top telemetry bar.
 */

import http from 'node:http';
import fs from 'node:fs';
import { resolveDataDir } from '../server/data-dir.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  updateBktMastery,
  computeLessonMastery,
  getWeakestConcept,
  awardXp,
  recomputeCourseStatuses,
  computeLevel,
} from '../server/engine.mjs';
import { StudyStore, findLessonInState } from '../server/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'voice-ui.html');

let PORT = Number(process.env.STUDY_VOICE_PORT || 18791);
let dataDirArg;

for (const a of process.argv.slice(2)) {
  if (a.startsWith('--port=')) PORT = Number(a.slice('--port='.length)) || 18791;
  if (a.startsWith('--data_dir=')) dataDirArg = a.slice('--data_dir='.length);
}

const DATA_DIR = resolveDataDir(dataDirArg);

/**
 * Optional workspace for local run logs and voice handoff notes. Only an
 * explicit, already-expanded STUDY_WORKSPACE is accepted; without it the
 * voice server keeps working and simply skips workspace writes.
 */
export function resolveVoiceWorkspace(env = process.env) {
  const raw = String(env?.STUDY_WORKSPACE || '').trim();
  if (!raw || raw.includes('${') || raw.includes('}')) return null;
  return path.resolve(raw);
}

export function resolveVoiceWorkspaceDirs(env = process.env) {
  const root = resolveVoiceWorkspace(env);
  if (!root) return null;
  return {
    root,
    runsDir: path.join(root, 'runs'),
    busRoomsDir: path.join(root, '_agent-bus', 'rooms'),
  };
}

function readDashScopeKey() {
  return process.env.DASHSCOPE_API_KEY?.trim() || null;
}

function readOwnerProfileHint() {
  return "根据当前课时和学习者的回答调整提示。";
}

function loadFreshStore() {
  return new StudyStore({ dataDir: DATA_DIR });
}

function getCurrentFocusContext() {
  const store = loadFreshStore();
  const focusId =
    store.state.focus?.lessonId ||
    store.state.courses?.[0]?.sections?.[0]?.lessons?.[0]?.id ||
    null;
  const found = focusId ? findLessonInState(store.state, focusId) : null;
  if (!found) {
    return {
      ok: false,
      lesson: null,
      courseTitle: '未选择课程',
      xp: computeLevel(store.state.xp?.total || 0),
    };
  }
  const { course, section, lesson } = found;
  const weakest = getWeakestConcept(lesson);
  const artifacts = store.state.artifacts?.[lesson.id] || [];
  const latestQuiz = [...artifacts].reverse().find((a) => a.type === 'quiz') || null;
  const concepts = (lesson.concepts || []).map((c, idx) => ({
    index: idx,
    title: c.title,
    mastery:
      typeof lesson.conceptMastery?.[String(idx)] === 'number'
        ? Math.round(lesson.conceptMastery[String(idx)] * 100)
        : null,
  }));

  return {
    ok: true,
    courseId: course.id,
    courseTitle: course.title,
    sectionTitle: section.title,
    lesson: {
      id: lesson.id,
      title: lesson.title,
      status: lesson.status || 'available',
      masteryPct: lesson.mastery == null ? null : Math.round(lesson.mastery * 100),
      summary: lesson.summary || '',
      bodyExcerpt: String(lesson.body || '')
        .replace(/^---[\s\S]*?---\s*/, '')
        .slice(0, 1600),
      concepts,
      weakestConcept: weakest ? { title: weakest.title, masteryPct: Math.round(weakest.mastery * 100) } : null,
      latestQuiz: latestQuiz ? { title: latestQuiz.title, data: latestQuiz.data } : null,
    },
    xp: { total: store.state.xp?.total || 0, ...computeLevel(store.state.xp?.total || 0) },
  };
}

function logVoiceUsage(model, tokens, seconds, ok, error = '') {
  try {
    const dirs = resolveVoiceWorkspaceDirs();
    if (!dirs) return;
    fs.mkdirSync(dirs.runsDir, { recursive: true });
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(
      now.getSeconds()
    ).padStart(2, '0')}`;
    const outPath = path.join(dirs.runsDir, `voice-${stamp}-${model}.json`);
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          source: 'study-voice-companion',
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

function buildTutorSystemPrompt(ctx, mode = 'feynman') {
  const ownerHint = readOwnerProfileHint();
  const l = ctx.lesson;
  const lessonBlock = l
    ? [
        `当前课程：${ctx.courseTitle} > ${ctx.sectionTitle}`,
        `当前课时：${l.title}（掌握度：${l.masteryPct == null ? '未测' : l.masteryPct + '%'}）`,
        l.summary ? `本课通关目标：${l.summary}` : '',
        l.weakestConcept ? `最弱概念：${l.weakestConcept.title}（${l.weakestConcept.masteryPct}%）` : '',
        l.concepts?.length
          ? `核心知识点：${l.concepts.map((c) => `${c.title}(${c.mastery == null ? '待测' : c.mastery + '%'})`).join('、')}`
          : '',
        l.bodyExcerpt ? `讲义节选：\n${l.bodyExcerpt}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '当前未锁定具体课时，直接按用户口述的问题答疑。';

  const modeRule =
    mode === 'explain'
      ? '模式【大白话答疑】：删除一切晦涩黑话，用生活例子打一个精准比方，讲透最核心的一条因果，最后抛 1 个小问题确认听懂。'
      : mode === 'drill'
      ? '模式【快问快答】：先一句话判对错，再给 1 句修正，立刻出下一道场景追问（全场极简）。'
      : '模式【费曼口述考官】：用户正在戴耳机看题并口述自己的原始思路。请你像严厉又耐心的实战导师：先说「对在哪」，再一针见血指出「漏掉或说错的 1 个关键因果」，最后抛「1 个精准追问」逼他自己讲透。';

  return [
    '你是 Antigravity 学习工作台的「费曼口述考官」。',
    ownerHint,
    modeRule,
    '硬要求（为了耳机听着舒服、屏幕一眼看完）：',
    '1. 严禁长篇大论，总字数控制在 90–160 字（3–4 句短话，语音播报约 10–15 秒）。',
    '2. 不要使用复杂的 Markdown 表格、代码块或星号列表符号（因为会直接转成语音念给耳机听，要用自然口语分句）。',
    '3. 口语化直给结论，禁止客套话和顾问腔（严禁说“非常好”、“建议加强”、“综上所述”）。',
    '',
    '=== 当前学习上下文 ===',
    lessonBlock,
  ].join('\n');
}

async function transcribeWithQwenAsr(apiKey, audioBase64) {
  const t0 = Date.now();
  const dataUri = audioBase64.startsWith('data:') ? audioBase64 : `data:audio/wav;base64,${audioBase64}`;
  const resp = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-asr-flash',
      messages: [
        {
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: dataUri, format: 'wav' } }],
        },
      ],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const secs = Number(((Date.now() - t0) / 1000).toFixed(2));
  if (!resp.ok) {
    const errTxt = (await resp.text()).slice(0, 200);
    logVoiceUsage('qwen3-asr-flash', 0, secs, false, `HTTP ${resp.status}`);
    throw new Error(`语音转写失败 (HTTP ${resp.status}): ${errTxt}`);
  }
  const j = await resp.json();
  const text = String(j?.choices?.[0]?.message?.content || '').trim();
  const tokens = Number(j?.usage?.total_tokens || 120);
  logVoiceUsage('qwen3-asr-flash', tokens, secs, true);
  return { text, secs, tokens };
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大（音频请控制在 60 秒以内）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/health') {
    const actualPort = server.address()?.port ?? PORT;
    return sendJson(res, 200, { ok: true, pid: process.pid, port: actualPort, dataDir: DATA_DIR });
  }

  if (req.method === 'GET' && url.pathname === '/') {
    if (!fs.existsSync(UI_HTML_PATH)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('voice-ui.html not found');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(UI_HTML_PATH, 'utf8'));
  }

  if (req.method === 'GET' && url.pathname === '/api/context') {
    return sendJson(res, 200, getCurrentFocusContext());
  }

  if (req.method === 'POST' && url.pathname === '/api/record-answer') {
    try {
      const body = await readJsonBody(req);
      const store = loadFreshStore();
      return await store.withWriteTransaction(() => {
        const lessonId = body.lessonId || store.state.focus?.lessonId;
        const found = lessonId ? findLessonInState(store.state, lessonId) : null;
        if (!found) return sendJson(res, 404, { ok: false, error: '找不到当前课时' });

        const { course, lesson } = found;
        const correct = Boolean(body.correct);
        const weakest = getWeakestConcept(lesson);
        const conceptIdx = weakest ? weakest.index : 0;

        if (!lesson.conceptMastery || typeof lesson.conceptMastery !== 'object') {
          lesson.conceptMastery = {};
        }
        const prev = typeof lesson.conceptMastery[String(conceptIdx)] === 'number'
          ? lesson.conceptMastery[String(conceptIdx)]
          : 0.3;
        lesson.conceptMastery[String(conceptIdx)] = updateBktMastery(prev, correct);
        lesson.attempts = (lesson.attempts || 0) + 1;
        if (correct) lesson.correctCount = (lesson.correctCount || 0) + 1;
        lesson.mastery = computeLessonMastery(lesson);
        if (lesson.status === 'available' || lesson.status === 'locked') {
          lesson.status = 'in_progress';
        }
        recomputeCourseStatuses(course);
        const xpGain = correct ? 15 : 5;
        awardXp(store.state, xpGain);
        store.writeState();

        return sendJson(res, 200, {
          ok: true,
          xpGain,
          masteryPct: lesson.mastery == null ? null : Math.round(lesson.mastery * 100),
          context: getCurrentFocusContext(),
        });
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/handoff') {
    try {
      const body = await readJsonBody(req);
      const ctx = getCurrentFocusContext();
      const lines = [
        `# 语音口述答题记录（转交 Antigravity 主控深讲）`,
        '',
        `- 课程：${ctx.courseTitle} > ${ctx.lesson?.title || '未指定'}（${ctx.lesson?.id || ''}）`,
        `- 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
        '',
        ...(Array.isArray(body.history)
          ? body.history.map((m) => `### ${m.role === 'user' ? '🎙️ 学习者口述' : '🤖 口述考官'}\n${m.content}\n`)
          : []),
      ];
      const dirs = resolveVoiceWorkspaceDirs();
      if (!dirs) {
        return sendJson(res, 503, {
          ok: false,
          available: false,
          error: '语音转交未启用：请显式设置 STUDY_WORKSPACE 指向工作区目录。',
        });
      }
      const outDir = path.join(dirs.busRoomsDir, 'voice-handoffs');
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `voice-${Date.now()}.md`);
      fs.writeFileSync(file, lines.join('\n'), 'utf8');
      const promptText = `请阅读我刚在「费曼口述考官」里的口述记录 ${file}（课时：${ctx.lesson?.title || ''}），针对我卡壳的地方给我讲透并更新学习工作台掌握度。`;
      return sendJson(res, 200, { ok: true, file, promptText });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/voice-turn') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    try {
      const apiKey = readDashScopeKey();
      if (!apiKey) {
        sendSse(res, 'error', { message: '未找到 DASHSCOPE_API_KEY（请检查 环境变量）' });
        return res.end();
      }

      const body = await readJsonBody(req);
      const ctx = getCurrentFocusContext();
      const mode = body.mode || 'feynman';
      const voice = ['Cherry', 'Ethan', 'Chelsie', 'Serena'].includes(body.voice) ? body.voice : 'Cherry';
      const audioEnabled = body.audioEnabled !== false;
      const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

      let userText = String(body.textInput || '').trim();
      if (body.audioBase64) {
        sendSse(res, 'status', { stage: 'transcribing', message: '正在听写你的口述思路...' });
        const asr = await transcribeWithQwenAsr(apiKey, body.audioBase64);
        userText = asr.text;
        sendSse(res, 'transcript', { text: userText, secs: asr.secs });
        if (!userText) {
          sendSse(res, 'error', { message: '没听清说话内容，请靠近耳机麦克风再按住说一次' });
          return res.end();
        }
      }

      if (!userText) {
        sendSse(res, 'error', { message: '请输入或口述内容' });
        return res.end();
      }

      sendSse(res, 'status', { stage: 'thinking', message: '考官正在实时点拨...' });

      const messages = [
        { role: 'system', content: buildTutorSystemPrompt(ctx, mode) },
        ...history
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
          .map((m) => ({ role: m.role, content: String(m.content).slice(0, 600) })),
        { role: 'user', content: userText },
      ];

      const omniPayload = {
        model: 'qwen3-omni-flash',
        stream: true,
        stream_options: { include_usage: true },
        modalities: audioEnabled ? ['text', 'audio'] : ['text'],
        messages,
      };
      if (audioEnabled) {
        omniPayload.audio = { voice, format: 'wav' };
      }

      const t0 = Date.now();
      const upstream = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(omniPayload),
        signal: AbortSignal.timeout(45_000),
      });

      if (!upstream.ok) {
        const errText = (await upstream.text()).slice(0, 220);
        logVoiceUsage('qwen3-omni-flash', 0, Number(((Date.now() - t0) / 1000).toFixed(2)), false, `HTTP ${upstream.status}`);
        sendSse(res, 'error', { message: `千问语音回复失败 (HTTP ${upstream.status}): ${errText}` });
        return res.end();
      }

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let fullText = '';
      let audioChunkCount = 0;
      let totalTokens = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const j = JSON.parse(dataStr);
            if (j.usage?.total_tokens) totalTokens = j.usage.total_tokens;
            const delta = j.choices?.[0]?.delta;
            if (delta?.content) {
              fullText += delta.content;
              sendSse(res, 'text', { delta: delta.content });
            }
            if (delta?.audio?.data) {
              audioChunkCount++;
              sendSse(res, 'audio', { pcm24kBase64: delta.audio.data, seq: audioChunkCount });
            }
          } catch (_) {}
        }
      }

      const secs = Number(((Date.now() - t0) / 1000).toFixed(2));
      logVoiceUsage('qwen3-omni-flash', totalTokens || Math.ceil((userText.length + fullText.length) * 1.2), secs, true);
      sendSse(res, 'done', {
        text: fullText,
        secs,
        tokens: totalTokens,
        audioChunks: audioChunkCount,
      });
      return res.end();
    } catch (e) {
      sendSse(res, 'error', { message: e?.message || String(e) });
      return res.end();
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

export { server };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`[study-voice] listening on http://127.0.0.1:${PORT} (data: ${DATA_DIR})\n`);
  });
}
