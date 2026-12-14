import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function completion(content, requestBody) {
  return {
    id: 'fake-completion',
    object: 'chat.completion',
    model: requestBody?.model || 'fake-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  };
}

async function startFakeModel() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    const key = new URL(req.url, 'http://127.0.0.1').pathname.split('/').filter(Boolean)[0] || '';
    requests.push({ key, path: req.url, headers: req.headers, body });

    if (key === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(completion('slow-answer', body)));
      return;
    }
    if (key === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fake failure' } }));
      return;
    }
    const reply =
      key === 'review-a'
        ? 'review-a-text'
        : key === 'review-b'
          ? 'review-b-text'
          : key === 'judge'
            ? 'judge-summary-text'
            : 'learn-answer-text';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion(reply, body)));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, requests, port: server.address().port };
}

test('real model entry points: learning, text interview, 2+1 council, cancel, dedupe, timeout, revision and MCP-only Web gates', { timeout: 60000 }, async (t) => {
  const fake = await startFakeModel();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-ai-http-'));
  const previousEnv = { ...process.env };
  const previousArgv = [...process.argv];
  const route = (id) => ({
    id,
    label: `Fake ${id}`,
    icon: '🧪',
    kind: 'api',
    model: `model-${id}`,
    credentialEnv: 'TEST_MODEL_KEY',
    baseUrl: `http://127.0.0.1:${fake.port}/${id}`,
    systemHint: `hint-${id}`,
    description: 'local fake route',
  });

  Object.assign(process.env, {
    STUDY_DATA_DIR: dir,
    STUDY_WEB_PORT: '0',
    STUDY_DISABLE_WEB: '0',
    STUDY_DSH_STATE: path.join(dir, 'missing.json'),
    STUDY_ENABLE_TELEMETRY: '0',
    STUDY_ENABLE_VOICE: '0',
    STUDY_ENABLE_INTERVIEW: '0',
    STUDY_ENABLE_COUNCIL: '1',
    STUDY_ENABLE_DISPATCH: '1',
    STUDY_WORKSPACE: dir,
    STUDY_ENABLE_HUB: '1',
    STUDY_SHARED_HUB_URL: 'file:///fake/hub.mjs',
    TEST_MODEL_KEY: 'fake-local-key',
    STUDY_MODEL_ROUTES: JSON.stringify(
      ['learn', 'review-a', 'review-b', 'judge', 'fail', 'slow'].map(route)
    ),
  });
  process.argv = [process.argv[0], 'server/index.mjs', '--web-only'];
  const mod = await import('../server/index.mjs?ai-integration=' + Date.now());
  process.argv = previousArgv;

  let base = '';
  for (let i = 0; i < 300; i += 1) {
    const address = mod.getWebBridgeAddress();
    if (address?.port) {
      base = `http://127.0.0.1:${address.port}`;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(base, 'web bridge did not start');

  t.after(async () => {
    await mod.closeWebBridge();
    fake.server.closeAllConnections?.();
    await new Promise((resolve) => fake.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key];
    }
    Object.assign(process.env, previousEnv);
  });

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
  const tool = async (name, args) => {
    const { body } = await post(name, args);
    if (body.isError) {
      throw new Error(`${name}: ${body.content?.[0]?.text || 'tool error'}`);
    }
    return body.structuredContent || {};
  };
  const waitRun = async (name, runId, statuses = ['completed', 'failed', 'cancelled', 'timed_out']) => {
    const deadline = Date.now() + 15000;
    let last = null;
    while (Date.now() < deadline) {
      const sc = await tool(name, { action: 'poll', runId });
      last = sc.run;
      if (last && statuses.includes(last.status)) return last;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.fail(`run ${runId} did not settle: ${JSON.stringify(last)}`);
  };

  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.capabilities.dispatch.enabled, true);
  assert.equal(health.capabilities.hub.enabled, true);
  assert.equal((await post('study_app_dispatch', { action: 'state' })).status, 403);
  assert.equal((await post('study_app_hub', { action: 'audit' })).status, 403);
  const routeList = await tool('study_get_routes', {});
  assert.ok(routeList.routes.some((item) => item.id === 'learn'));
  assert.doesNotMatch(JSON.stringify(routeList), /fake-local-key|baseUrl|127\.0\.0\.1/);

  // Learning Q&A on a real non-host route.
  await tool('study_app_set_model_route', { routeId: 'learn' });
  const first = await tool('study_app_ask', {
    action: 'start',
    question: '为什么缓存会失效？',
    idempotencyKey: 'ask-1',
  });
  assert.ok(first.run?.id);
  const done = await waitRun('study_app_ask', first.run.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.result.answer, 'learn-answer-text');
  assert.ok(done.turnId);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'study-state.json'), 'utf8'));
  assert.equal(persisted.turns[done.turnId].status, 'submitted');
  assert.equal(persisted.turns[done.turnId].result.text, 'learn-answer-text');
  assert.ok(fake.requests.some((request) => request.key === 'learn'));
  assert.equal(fake.requests.find((request) => request.key === 'learn').headers.authorization, 'Bearer fake-local-key');
  assert.doesNotMatch(JSON.stringify(first), /fake-local-key|127\.0\.0\.1/);

  const beforeRetry = fake.requests.length;
  const retry = await tool('study_app_ask', {
    action: 'start',
    question: '为什么缓存会失效？',
    idempotencyKey: 'ask-1',
  });
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.run.id, first.run.id);
  assert.equal(fake.requests.length, beforeRetry);
  const conflict = await post('study_app_ask', {
    action: 'start',
    question: '换一个问题',
    idempotencyKey: 'ask-1',
  });
  assert.equal(conflict.body.isError, true);
  assert.match(conflict.body.content[0].text, /幂等键/);

  const beforeFailure = fake.requests.length;
  const failStart = await tool('study_app_ask', {
    action: 'start',
    routeId: 'fail',
    question: '失败路由',
    idempotencyKey: 'ask-fail',
  });
  const failed = await waitRun('study_app_ask', failStart.run.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'HTTP_ERROR');
  assert.equal(
    fake.requests.slice(beforeFailure).filter((request) => request.key === 'fail').length,
    1
  );
  assert.equal(
    fake.requests.slice(beforeFailure).filter((request) => request.key !== 'fail').length,
    0
  );

  // The page cannot smuggle a URL or a key through the strict tool schema.
  const injected = await post('study_app_ask', {
    action: 'start',
    question: 'x',
    baseUrl: 'http://evil.example',
    apiKey: 'leak',
  });
  assert.equal(injected.status, 400);

  // Cancellation aborts the in-flight request.
  const cancelStart = await tool('study_app_ask', {
    action: 'start',
    routeId: 'slow',
    question: '慢请求',
    idempotencyKey: 'ask-cancel',
  });
  for (let i = 0; i < 200 && !fake.requests.some((request) => request.key === 'slow'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const cancelled = await tool('study_app_ask', { action: 'cancel', runId: cancelStart.run.id });
  assert.equal(cancelled.run.status, 'cancelled');
  assert.equal(cancelled.canceled, true);
  const cancelReplay = await tool('study_app_ask', {
    action: 'start',
    routeId: 'slow',
    question: '慢请求',
    idempotencyKey: 'ask-cancel',
  });
  assert.equal(cancelReplay.deduplicated, true);
  assert.equal(cancelReplay.run.id, cancelStart.run.id);

  // Timeout terminates the run.
  const timeoutStart = await tool('study_app_ask', {
    action: 'start',
    routeId: 'slow',
    question: '超时请求',
    idempotencyKey: 'ask-timeout',
    timeoutMs: 60,
  });
  const timedOut = await waitRun('study_app_ask', timeoutStart.run.id);
  assert.equal(timedOut.status, 'timed_out');
  assert.equal(timedOut.error.code, 'RUN_TIMEOUT');

  // Text interview uses the same real server-side path.
  const interview = await tool('study_app_interview_text', {
    action: 'start',
    routeId: 'learn',
    question: '客户临时改需求怎么办？',
    answer: '先确认范围与成本，再给替代方案。',
    track: 'fde',
    idempotencyKey: 'interview-1',
  });
  const interviewDone = await waitRun('study_app_interview_text', interview.run.id);
  assert.equal(interviewDone.status, 'completed');
  assert.equal(interviewDone.result.answer, 'learn-answer-text');
  assert.ok(interviewDone.turnId);

  // The existing phone-interview tool also exposes the same text actions.
  const interviewAlias = await tool('study_app_interview', {
    action: 'text_start',
    routeId: 'learn',
    question: '你的最大项目挑战？',
    answer: '一次线上故障排查。',
    idempotencyKey: 'interview-alias-1',
  });
  let aliasDone = null;
  for (let i = 0; i < 300; i += 1) {
    const sc = await tool('study_app_interview', { action: 'text_poll', runId: interviewAlias.run.id });
    aliasDone = sc.run;
    if (aliasDone && ['completed', 'failed', 'cancelled', 'timed_out'].includes(aliasDone.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(aliasDone.status, 'completed');
  assert.equal(aliasDone.result.answer, 'learn-answer-text');

  const invalidCouncil = await post('study_app_council', {
    action: 'run',
    question: 'x',
    reviewRouteIds: ['review-a'],
    summaryRouteId: 'judge',
  });
  assert.equal(invalidCouncil.body.isError, true);
  assert.match(invalidCouncil.body.content[0].text, /2 个/);

  // Real 2-reviewer + 1-summarizer council.
  const councilStart = await tool('study_app_council', {
    action: 'run',
    question: '为什么缓存能提速？',
    answer: '因为缓存比数据库快，所以一定更快。',
    reviewRouteIds: ['review-a', 'review-b'],
    summaryRouteId: 'judge',
    idempotencyKey: 'council-run-1',
  });
  const councilDone = await waitRun('study_app_council', councilStart.run.id);
  assert.equal(councilDone.status, 'completed');
  assert.equal(councilDone.result.status, 'complete');
  assert.equal(councilDone.result.reviews.length, 2);
  assert.deepEqual(
    councilDone.result.reviews.map((review) => review.text),
    ['review-a-text', 'review-b-text']
  );
  assert.equal(councilDone.result.summary.text, 'judge-summary-text');
  assert.equal(councilDone.result.budget.totalRequests, 3);

  const beforePartial = fake.requests.length;
  const partialStart = await tool('study_app_council', {
    action: 'run',
    question: '失败评审',
    answer: '答案',
    reviewRouteIds: ['review-a', 'fail'],
    summaryRouteId: 'judge',
    idempotencyKey: 'council-run-partial',
  });
  const partial = await waitRun('study_app_council', partialStart.run.id);
  assert.equal(partial.status, 'completed');
  assert.equal(partial.result.status, 'partial');
  const failedReview = partial.result.reviews.find((review) => review.routeId === 'fail');
  assert.equal(failedReview.ok, false);
  assert.equal(failedReview.error.code, 'HTTP_ERROR');
  assert.equal(partial.result.summary.text, 'judge-summary-text');
  assert.equal(
    fake.requests.slice(beforePartial).filter((request) => request.key === 'fail').length,
    1
  );

  // Host route returns a copyable turnId task; ordinary browser can fill it in.
  await tool('study_app_set_model_route', { routeId: 'host' });
  const hostTask = await tool('study_app_ask', {
    action: 'prepare_host',
    question: '宿主模式怎么回填？',
    idempotencyKey: 'host-ask-1',
  });
  assert.ok(hostTask.turn?.id);
  assert.match(hostTask.hostTask, new RegExp(hostTask.turn.id));
  assert.match(hostTask.hostTask, /study_submit_turn/);
  const manual = await tool('study_submit_turn', {
    turnId: hostTask.turn.id,
    expectedRevision: hostTask.turn.revision,
    idempotencyKey: 'manual-ask-submit',
    result: { text: '人工回填的宿主答案', reviewer: 'host' },
  });
  assert.equal(manual.turn.status, 'submitted');
  assert.equal(manual.turn.revision, hostTask.turn.revision + 1);
  const stale = await post('study_submit_turn', {
    turnId: hostTask.turn.id,
    expectedRevision: 99,
    idempotencyKey: 'manual-ask-stale',
    result: { text: '过期覆盖', reviewer: 'host' },
  });
  assert.equal(stale.body.isError, true);
  assert.match(stale.body.content[0].text, /revision/);

  // Direct prepare/submit also exposes the same optimistic guard.
  const prepared = await tool('study_prepare_turn', {
    prompt: '准备一个带版本的回合',
    idempotencyKey: 'revision-direct-1',
  });
  const stalePrepare = await post('study_prepare_turn', {
    prompt: '准备一个带版本的回合',
    idempotencyKey: 'revision-direct-1',
    expectedRevision: 5,
  });
  assert.equal(stalePrepare.body.isError, true);
  const staleSubmit = await post('study_submit_turn', {
    turnId: prepared.turn.id,
    expectedRevision: 5,
    result: { text: 'x' },
  });
  assert.equal(staleSubmit.body.isError, true);
  assert.match(staleSubmit.body.content[0].text, /revision/);
});
