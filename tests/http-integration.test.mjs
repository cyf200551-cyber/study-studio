import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('real HTTP bridge: routing, persistent idempotent turns, council, and capability gates', { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-http-'));
  const previousEnv = { ...process.env };
  const previousArgv = [...process.argv];
  Object.assign(process.env, {
    STUDY_DATA_DIR: dir,
    STUDY_WEB_PORT: '0',
    STUDY_DISABLE_WEB: '0',
    STUDY_DSH_STATE: path.join(dir, 'missing.json'),
    STUDY_ENABLE_TELEMETRY: '0',
    STUDY_ENABLE_DISPATCH: '0',
    STUDY_ENABLE_VOICE: '0',
    STUDY_ENABLE_INTERVIEW: '0',
    DEEPSEEK_API_KEY: 'fixture-deepseek',
    GLM_API_KEY: 'fixture-glm',
  });
  process.argv = [process.argv[0], 'server/index.mjs', '--web-only'];
  const mod = await import('../server/index.mjs?' + Date.now());
  process.argv = previousArgv;

  let base = '';
  for (let i = 0; i < 200; i += 1) {
    const address = mod.getWebBridgeAddress();
    if (address?.port) {
      base = `http://127.0.0.1:${address.port}`;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(base, 'web bridge did not start');
  t.after(async () => {
    await mod.closeWebBridge();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key];
    }
    Object.assign(process.env, previousEnv);
  });

  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.capabilities.telemetry.enabled, false);
  assert.equal(health.capabilities.interview.enabled, false);
  assert.ok(health.routes.some((route) => route.id === 'dsh' && route.available));

  const html = await (await fetch(base + '/')).text();
  const token = html.match(/name="study-session" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  const post = async (name, args = {}) => {
    const response = await fetch(base + '/api/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-study-session': token },
      body: JSON.stringify({ name, arguments: args }),
    });
    return { status: response.status, body: await response.json() };
  };

  const state = await post('study_app_state');
  assert.equal(state.status, 200);
  assert.ok(state.body.structuredContent.catalog.modelRouting.routes.length >= 5);
  assert.equal(state.body.structuredContent.catalog.capabilities.dispatch.enabled, false);

  const route = await post('study_app_set_model_route', { routeId: 'dsh' });
  assert.equal(route.status, 200);
  assert.equal(route.body.structuredContent.modelRouting.selectedRouteId, 'dsh');
  const rejectedRoute = await post('study_app_set_model_route', { routeId: 'kimi' });
  assert.equal(rejectedRoute.body.isError, true);
  assert.match(rejectedRoute.body.content[0].text, /未配置凭据/);

  const prepareBody = { prompt: '用一句话解释缓存为什么会失效', idempotencyKey: 'http-prep-1' };
  const prepare = await post('study_prepare_turn', prepareBody);
  assert.equal(prepare.status, 200);
  const turn = prepare.body.structuredContent.turn;
  assert.equal(turn.routeId, 'dsh');
  assert.equal(turn.status, 'prepared');
  assert.match(turn.prompt, /缓存为什么会失效/);

  const prepareReplay = await post('study_prepare_turn', prepareBody);
  assert.equal(prepareReplay.body.structuredContent.deduplicated, true);
  assert.equal(prepareReplay.body.structuredContent.turn.id, turn.id);
  const prepareConflict = await post('study_prepare_turn', {
    prompt: '另一个任务',
    idempotencyKey: 'http-prep-1',
  });
  assert.equal(prepareConflict.body.isError, true);

  const submitBody = {
    turnId: turn.id,
    idempotencyKey: 'http-submit-1',
    result: { text: '缓存失效来自过期、淘汰和一致性', score: 8, verdict: '基本清楚' },
  };
  const submit = await post('study_submit_turn', submitBody);
  assert.equal(submit.status, 200);
  assert.equal(submit.body.structuredContent.turn.status, 'submitted');
  const submitReplay = await post('study_submit_turn', submitBody);
  assert.equal(submitReplay.body.structuredContent.deduplicated, true);
  assert.equal(submitReplay.body.structuredContent.turn.submittedAt, submit.body.structuredContent.turn.submittedAt);
  const submitConflict = await post('study_submit_turn', {
    ...submitBody,
    result: { text: '完全不同的答案', score: 1 },
  });
  assert.equal(submitConflict.body.isError, true);

  // Concurrent duplicate preparation/submission must converge on one record.
  const racePrepares = await Promise.all(
    Array.from({ length: 6 }, () =>
      post('study_prepare_turn', { prompt: '并发回合', idempotencyKey: 'http-race-prep' })
    )
  );
  const raceTurnIds = new Set(
    racePrepares.map((item) => item.body.structuredContent.turn.id)
  );
  assert.equal(raceTurnIds.size, 1);
  assert.equal(
    racePrepares.filter((item) => item.body.structuredContent.deduplicated === false).length,
    1
  );
  const raceTurnId = [...raceTurnIds][0];
  const raceSubmits = await Promise.all(
    Array.from({ length: 6 }, () =>
      post('study_submit_turn', {
        turnId: raceTurnId,
        idempotencyKey: 'http-race-submit',
        result: { text: '并发结果一致', score: 7 },
      })
    )
  );
  assert.equal(
    raceSubmits.filter((item) => item.body.structuredContent.deduplicated === false).length,
    1
  );

  const councilPrepare = await post('study_app_council', {
    action: 'prepare',
    question: '为什么缓存能提速？',
    answer: '因为缓存比数据库快，所以一定更快。',
    idempotencyKey: 'http-council-1',
  });
  assert.equal(councilPrepare.status, 200);
  const council = councilPrepare.body.structuredContent.council;
  assert.equal(council.roles.length, 4);
  assert.equal(council.turns.length, 4);
  const councilReplay = await post('study_app_council', {
    action: 'prepare',
    question: '为什么缓存能提速？',
    answer: '因为缓存比数据库快，所以一定更快。',
    idempotencyKey: 'http-council-1',
  });
  assert.equal(councilReplay.body.structuredContent.deduplicated, true);
  assert.equal(councilReplay.body.structuredContent.council.id, council.id);

  let finalCouncil = null;
  for (const [index, role] of council.roles.entries()) {
    const response = await post('study_submit_turn', {
      turnId: role.turnId,
      idempotencyKey: `http-wolf-${index}`,
      result: {
        text: JSON.stringify({
          verdict: `结论 ${index}`,
          strengths: ['结论清楚'],
          gaps: ['缺少边界条件'],
          nextStep: '补一个反例',
          score: 7 + index / 2,
        }),
        score: 7 + index / 2,
      },
    });
    assert.equal(response.body.isError, undefined);
    finalCouncil = response.body.structuredContent.council || finalCouncil;
  }
  assert.equal(finalCouncil.status, 'complete');
  assert.equal(finalCouncil.synthesis.avgScore, 7.75);
  assert.match(finalCouncil.synthesis.verdict, /基本过关/);

  const councilState = await post('study_get_council', { councilId: council.id });
  assert.equal(councilState.body.structuredContent.council.id, council.id);

  const voiceStatus = await post('study_app_voice', { action: 'status' });
  assert.equal(voiceStatus.body.structuredContent.voiceStatus.enabled, false);
  const voiceStart = await post('study_app_voice', { action: 'start' });
  assert.equal(voiceStart.body.isError, true);
  assert.match(voiceStart.body.content[0].text, /未启用/);
  const interviewBlind = await post('study_app_interview', { action: 'start' });
  assert.equal(interviewBlind.body.isError, true);
  assert.match(interviewBlind.body.content[0].text, /挂断按钮/);
  const interviewGated = await post('study_app_interview', { action: 'start', confirmUiOpen: true });
  assert.equal(interviewGated.body.isError, true);
  assert.match(interviewGated.body.content[0].text, /未启用/);
  assert.equal((await post('study_app_telemetry', {})).body.isError, true);
  assert.equal((await post('study_app_dispatch', { action: 'state' })).status, 403);

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'study-state.json'), 'utf8'));
  assert.equal(persisted.modelRouting.selectedRouteId, 'dsh');
  assert.ok(persisted.turns[turn.id]);
  assert.equal(persisted.turns[turn.id].status, 'submitted');
  assert.ok(persisted.councils[council.id]);
  assert.equal(persisted.councils[council.id].status, 'complete');
});
