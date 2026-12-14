import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const ROOT = path.resolve(process.cwd());

const PACKAGES = [
  {
    name: 'dispatch',
    dir: 'extensions/study-dispatch',
    legacy: 'server/dispatch.mjs',
    sample: 'resolveWorkspaceRoot',
  },
  {
    name: 'telemetry',
    dir: 'extensions/study-telemetry',
    legacy: 'server/telemetry.mjs',
    sample: 'collectTelemetry',
  },
  {
    name: 'voice',
    dir: 'extensions/study-voice',
    legacy: 'server/voice-bridge.mjs',
    sample: 'getVoiceStatus',
  },
];

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), 'utf8'));
}

test('optional implementations are local packages behind stable legacy paths', async () => {
  const { loadOptionalFeature } = await import('../server/optional-features.mjs');
  for (const item of PACKAGES) {
    const pkg = readJson(`${item.dir}/package.json`);
    assert.equal(pkg.private, true);
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.exports['.'], './index.mjs');
    assert.equal(pkg.dependencies, undefined, `${item.name} must not download dependencies`);

    const packageModule = await import(new URL(`../${item.dir}/index.mjs`, import.meta.url));
    const legacyModule = await import(new URL(`../${item.legacy}`, import.meta.url));
    assert.equal(
      legacyModule[item.sample],
      packageModule[item.sample],
      `${item.legacy} must re-export the package implementation`
    );
    assert.equal(await loadOptionalFeature(item.name), packageModule);
  }

  const legacyAudio = await import(new URL('../server/audio-posix.mjs', import.meta.url));
  const packageAudio = await import(
    new URL('../extensions/study-voice/audio-posix.mjs', import.meta.url)
  );
  assert.equal(legacyAudio.createPosixAudioBackend, packageAudio.createPosixAudioBackend);

  // The optional voice package must be self-contained: its Windows daemons
  // resolve inside the package rather than back into the core server tree.
  for (const helper of ['mic-stream.ps1', 'pcm-player.ps1']) {
    assert.equal(
      fs.existsSync(path.join(ROOT, 'extensions/study-voice/voice', helper)),
      true,
      `voice package is missing ${helper}`
    );
  }
});

test('core entry point only references optional features through the lazy loader', () => {
  const core = fs.readFileSync(path.join(ROOT, 'server/index.mjs'), 'utf8');
  for (const item of PACKAGES) {
    assert.doesNotMatch(
      core,
      new RegExp(`from\\s+['"]\\./${path.basename(item.legacy)}['"]`),
      `server/index.mjs must not statically import ${item.legacy}`
    );
    assert.match(
      core,
      new RegExp(`loadOptionalFeature\\('${item.name}'\\)`),
      `server/index.mjs must load ${item.name} lazily`
    );
  }
  assert.doesNotMatch(core, /from\s+['"]\.\/audio-(posix|wav)\.mjs['"]/);
  assert.ok(!core.includes('warmUpMicDaemon'));
  assert.ok(!core.includes('setInterval'));
});

test(
  'isolated copy without optional implementations starts core and completes starter course I/O',
  { timeout: 45000 },
  async (t) => {
    const copyRoot = fs.mkdtempSync(path.join(ROOT, '.study-core-isolation-'));
    const dataDir = path.join(copyRoot, 'data');
    const logFile = path.join(copyRoot, 'server.stderr.log');
    const logFd = fs.openSync(logFile, 'w');
    let child = null;
    let closed = null;

    t.after(async () => {
      if (child && child.exitCode === null && !child.killed) child.kill();
      if (closed) {
        await Promise.race([
          closed,
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
      }
      try {
        fs.closeSync(logFd);
      } catch {}
      fs.rmSync(copyRoot, { recursive: true, force: true });
    });

    // Copy only the core server and the built UI. The optional implementation
    // directories are intentionally absent, so any eager import would crash.
    fs.cpSync(path.join(ROOT, 'server'), path.join(copyRoot, 'server'), { recursive: true });
    fs.mkdirSync(path.join(copyRoot, 'ui', 'dist'), { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, 'ui', 'dist', 'app.html'),
      path.join(copyRoot, 'ui', 'dist', 'app.html')
    );
    fs.mkdirSync(dataDir, { recursive: true });

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (
        key === 'DASHSCOPE_API_KEY' ||
        key === 'STUDY_WORKSPACE' ||
        key === 'STUDY_LEDGER_PATH' ||
        key === 'STUDY_SHARED_HUB_URL' ||
        key.startsWith('STUDY_ENABLE_')
      ) {
        delete env[key];
      }
    }
    Object.assign(env, {
      STUDY_DATA_DIR: dataDir,
      STUDY_DSH_STATE: path.join(dataDir, 'missing.json'),
      STUDY_WEB_PORT: '0',
      STUDY_DISABLE_WEB: '0',
      STUDY_ENABLE_DISPATCH: '0',
      STUDY_ENABLE_TELEMETRY: '0',
      STUDY_ENABLE_VOICE: '0',
      STUDY_ENABLE_INTERVIEW: '0',
      STUDY_ENABLE_HUB: '0',
      STUDY_ENABLE_DSH_IMPORT: '0',
    });

    assert.equal(fs.existsSync(path.join(copyRoot, 'extensions')), false);
    assert.equal(fs.existsSync(path.join(copyRoot, 'server', 'optional-features.mjs')), true);

    child = spawn(
      process.execPath,
      [path.join(copyRoot, 'server', 'index.mjs'), '--web-only', `--data_dir=${dataDir}`],
      { cwd: copyRoot, env, stdio: ['ignore', 'ignore', logFd] }
    );
    closed = once(child, 'close');

    let base = '';
    for (let i = 0; i < 300; i += 1) {
      const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      const port = log.match(/ready at http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) {
        base = `http://127.0.0.1:${port}`;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!base) {
      throw new Error(
        `isolated core did not start:\n${fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''}`
      );
    }

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.capabilities.core.enabled, true);
    assert.equal(health.capabilities.dispatch.enabled, false);
    assert.equal(health.capabilities.telemetry.enabled, false);
    assert.equal(health.capabilities.voice.enabled, false);
    assert.equal(health.capabilities.interview.enabled, false);

    const html = await (await fetch(base)).text();
    const token = html.match(/name="study-session" content="([a-f0-9]+)"/)?.[1];
    assert.ok(token, 'local web bridge must issue a session token');

    const post = async (name, args = {}) => {
      const response = await fetch(`${base}/api/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-study-session': token },
        body: JSON.stringify({ name, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    };

    // Disabled optional tools must answer without importing their packages.
    const initial = await post('study_app_state');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.structuredContent.telemetry, null);
    const voiceStatus = await post('study_app_voice', { action: 'status' });
    assert.equal(voiceStatus.status, 200);
    assert.equal(voiceStatus.body.structuredContent.voiceStatus.enabled, false);
    assert.equal(voiceStatus.body.structuredContent.voiceStatus.recording, false);
    const interviewPoll = await post('study_app_interview', { action: 'poll' });
    assert.equal(interviewPoll.status, 200);
    assert.equal(interviewPoll.body.structuredContent.interviewCall.active, false);

    // Starter course: import (write), read lesson body, save note, record answer.
    const imported = await post('study_import_starter');
    assert.equal(imported.status, 200);
    assert.equal(imported.body.structuredContent.courseId, 'study-starter');

    const stateAfterImport = await post('study_app_state');
    const catalog = stateAfterImport.body.structuredContent.catalog;
    assert.ok(catalog.courses.some((course) => course.id === 'study-starter'));
    const course = catalog.courses.find((item) => item.id === 'study-starter');
    const lesson = course.sections
      .flatMap((section) => section.lessons)
      .find((item) => item.kind === 'study');
    assert.ok(lesson?.id, 'starter course must contain a study lesson');

    const detail = await post('study_get_lesson', { lessonId: lesson.id });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.structuredContent.lesson.id, lesson.id);
    assert.ok(detail.body.structuredContent.lesson.body.length > 0);

    const note = await post('study_save_note', {
      lessonId: lesson.id,
      zone: 'record',
      title: '隔离副本读课笔记',
      text: '核心文本模式在可选实现缺失时仍可读写。',
    });
    assert.equal(note.status, 200);
    assert.equal(note.body.structuredContent.note.zone, 'record');

    const answered = await post('study_record_answer', {
      lessonId: lesson.id,
      concept: 0,
      correct: true,
      question: '这节入门课的核心是什么？',
      learnerAnswer: '先讲清概念，再用小练习验证。',
      rationale: '答案覆盖了学习闭环。',
    });
    assert.equal(answered.status, 200);
    assert.equal(answered.body.structuredContent.correct, true);

    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'study-state.json'), 'utf8'));
    const persistedCourse = persisted.courses.find((item) => item.id === 'study-starter');
    assert.ok(persistedCourse);
    const persistedLesson = persistedCourse.sections
      .flatMap((section) => section.lessons)
      .find((item) => item.id === lesson.id);
    assert.ok(persistedLesson.attempts >= 1);
    assert.ok(persistedLesson.notes.some((item) => item.title === '隔离副本读课笔记'));

    assert.equal(child.exitCode, null, 'core server must stay alive without optional packages');
    const log = fs.readFileSync(logFile, 'utf8');
    assert.doesNotMatch(log, /ERR_MODULE_NOT_FOUND|Cannot find module/);
  }
);
