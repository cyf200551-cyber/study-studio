import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  BRAIN_LIMITS,
  BrainProviderError,
  COUNCIL_BUDGET,
  generateText,
  runCouncil,
} from '../server/brain-provider.mjs';

const requests = [];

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
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

const server = http.createServer(async (req, res) => {
  let bodyText = '';
  for await (const chunk of req) bodyText += chunk.toString('utf8');
  let body = null;
  try {
    body = JSON.parse(bodyText);
  } catch {
    body = null;
  }

  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  requests.push({ path, method: req.method, headers: req.headers, body, bodyText });
  const key = path.split('/').filter(Boolean)[0] || '';

  function sendJson(status, value, extraHeaders = {}) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    });
    res.end(JSON.stringify(value));
  }

  function sendText(status, value, contentType = 'text/plain') {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'content-type': contentType });
    res.end(value);
  }

  if (key === 'slow') {
    await new Promise((resolve) => setTimeout(resolve, 300));
    sendJson(200, completion('slow-reply', body));
    return;
  }
  if (key === 'redirect') {
    res.writeHead(302, { location: '/sink' });
    res.end();
    return;
  }
  if (key === 'sink') {
    sendJson(200, completion('sink-reply', body));
    return;
  }
  if (key === 'err') {
    sendJson(500, { error: { message: 'fake upstream failure' } });
    return;
  }
  if (key === 'keyleak') {
    sendJson(500, { error: { message: 'bad key test-secret' } });
    return;
  }
  if (key === 'badjson') {
    sendText(200, '<html>not json</html>', 'text/html');
    return;
  }
  if (key === 'empty') {
    sendJson(200, { choices: [] });
    return;
  }
  if (key === 'huge') {
    sendJson(200, {
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'x'.repeat(BRAIN_LIMITS.maxResponseBytes + 1024),
          },
        },
      ],
    });
    return;
  }
  if (key === 'long-a' || key === 'long-b') {
    sendJson(200, completion(`${key}-`.repeat(1500).slice(0, 9000), body));
    return;
  }

  const reply =
    key === 'summary'
      ? 'summary-reply'
      : key === 'a'
        ? 'a-reply'
        : key === 'b'
          ? 'b-reply'
          : `${key || 'ok'}-reply`;
  sendJson(200, completion(reply, body));
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const port = server.address().port;

const savedEnv = {
  STUDY_MODEL_ROUTES: process.env.STUDY_MODEL_ROUTES,
  BRAIN_TEST_KEY: process.env.BRAIN_TEST_KEY,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
  GLM_API_KEY: process.env.GLM_API_KEY,
  MOONSHOT_API_KEY: process.env.MOONSHOT_API_KEY,
};

after(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  for (const name of [
    'DEEPSEEK_API_KEY',
    'DASHSCOPE_API_KEY',
    'GLM_API_KEY',
    'MOONSHOT_API_KEY',
  ]) {
    delete process.env[name];
  }
  delete process.env.STUDY_MODEL_ROUTES;
  process.env.BRAIN_TEST_KEY = 'test-secret';
});

function route(id, path, extra = {}) {
  return {
    id,
    label: `Fake ${id}`,
    icon: '🧪',
    kind: 'api',
    model: `model-${id}`,
    credentialEnv: 'BRAIN_TEST_KEY',
    baseUrl: `http://127.0.0.1:${port}${path}`,
    systemHint: `hint-${id}`,
    description: 'local fake route',
    ...extra,
  };
}

function setRoutes(routes) {
  process.env.STUDY_MODEL_ROUTES = JSON.stringify(routes);
}

function isCode(code) {
  return (error) => {
    assert.ok(
      error instanceof BrainProviderError,
      `expected BrainProviderError, got ${error?.name}: ${error?.message}`
    );
    assert.equal(error.code, code);
    return true;
  };
}

test(
  'generateText performs a real HTTP call with server-side baseUrl and bearer credential',
  { timeout: 10_000 },
  async () => {
    setRoutes([route('fake-ok', '/ok')]);

    const result = await generateText(
      'fake-ok',
      [
        { role: 'system', content: '你是测试导师。' },
        { role: 'user', content: '你好' },
      ],
      {
        maxOutputTokens: 128,
        temperature: 0.2,
        // Callers cannot inject an endpoint; the server-side registry wins.
        baseUrl: 'http://127.0.0.1:1/ignored',
      }
    );

    assert.equal(result.text, 'ok-reply');
    assert.equal(result.routeId, 'fake-ok');
    assert.equal(result.model, 'model-fake-ok');
    assert.equal(result.finishReason, 'stop');
    assert.deepEqual(result.usage, {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
    assert.ok(result.durationMs >= 0);

    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/ok/chat/completions');
    assert.equal(request.headers.authorization, 'Bearer test-secret');
    assert.match(request.headers['content-type'], /^application\/json/);
    assert.equal(request.body.model, 'model-fake-ok');
    assert.equal(request.body.stream, false);
    assert.equal(request.body.max_tokens, 128);
    assert.equal(request.body.temperature, 0.2);
    assert.deepEqual(request.body.messages, [
      { role: 'system', content: '你是测试导师。' },
      { role: 'user', content: '你好' },
    ]);
  }
);

test(
  'loopback local routes can run without credentials and without an auth header',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('local-ok', '/ok', { kind: 'local', credentialEnv: null }),
    ]);

    const result = await generateText('local-ok', [
      { role: 'user', content: 'local' },
    ]);

    assert.equal(result.text, 'ok-reply');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.authorization, undefined);
  }
);

test('host routes are refused before any network request', async () => {
  setRoutes([route('fake-ok', '/ok')]);

  await assert.rejects(
    generateText('host', [{ role: 'user', content: 'x' }]),
    isCode('HOST_ROUTE_NO_NETWORK')
  );
  await assert.rejects(
    runCouncil(['host', 'fake-ok'], 'fake-ok', { question: 'x' }),
    isCode('HOST_ROUTE_NO_NETWORK')
  );
  assert.equal(requests.length, 0);
});

test(
  'credential-bearing redirects are blocked and never followed',
  { timeout: 10_000 },
  async () => {
    setRoutes([route('fake-redirect', '/redirect')]);

    await assert.rejects(
      generateText('fake-redirect', [{ role: 'user', content: 'go' }]),
      (error) => {
        assert.ok(error instanceof BrainProviderError);
        assert.equal(error.code, 'REDIRECT_BLOCKED');
        assert.doesNotMatch(error.message, /test-secret/);
        return true;
      }
    );

    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/redirect/chat/completions');
    assert.equal(requests.filter((request) => request.path === '/sink').length, 0);
  }
);

test(
  'timeouts and caller aborts cancel the HTTP request',
  { timeout: 10_000 },
  async () => {
    setRoutes([route('fake-slow', '/slow')]);

    await assert.rejects(
      generateText('fake-slow', [{ role: 'user', content: 'slow' }], {
        timeoutMs: 60,
      }),
      isCode('TIMEOUT')
    );
    assert.equal(requests.length, 1);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(
      generateText('fake-slow', [{ role: 'user', content: 'slow' }], {
        signal: alreadyAborted.signal,
      }),
      isCode('ABORTED')
    );
    assert.equal(requests.length, 1);

    const controller = new AbortController();
    const pending = generateText(
      'fake-slow',
      [{ role: 'user', content: 'slow' }],
      { signal: controller.signal, timeoutMs: 2000 }
    );
    const deadline = Date.now() + 2000;
    while (requests.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requests.length, 2);
    controller.abort();
    await assert.rejects(pending, isCode('ABORTED'));
  }
);

test(
  'upstream HTTP, malformed and empty responses fail explicitly without retry',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('fake-err', '/err'),
      route('fake-bad', '/badjson'),
      route('fake-empty', '/empty'),
    ]);

    await assert.rejects(
      generateText('fake-err', [{ role: 'user', content: 'x' }]),
      (error) => {
        assert.ok(error instanceof BrainProviderError);
        assert.equal(error.code, 'HTTP_ERROR');
        assert.equal(error.status, 500);
        assert.match(error.message, /fake upstream failure/);
        return true;
      }
    );
    assert.equal(
      requests.filter((request) => request.path === '/err/chat/completions').length,
      1
    );

    await assert.rejects(
      generateText('fake-bad', [{ role: 'user', content: 'x' }]),
      isCode('INVALID_RESPONSE')
    );
    await assert.rejects(
      generateText('fake-empty', [{ role: 'user', content: 'x' }]),
      isCode('INVALID_RESPONSE')
    );

    // One HTTP attempt per call: no retry and no provider switch.
    assert.equal(requests.length, 3);
  }
);

test('provider error bodies cannot echo the bearer secret into errors', async () => {
  setRoutes([route('fake-leak', '/keyleak')]);

  await assert.rejects(
    generateText('fake-leak', [{ role: 'user', content: 'x' }]),
    (error) => {
      assert.ok(error instanceof BrainProviderError);
      assert.equal(error.code, 'HTTP_ERROR');
      assert.doesNotMatch(error.message, /test-secret/);
      assert.match(error.message, /\[redacted\]/);
      return true;
    }
  );
});

test('custom baseUrl is validated server-side and official keys stay on official origins', async () => {
  setRoutes([
    route('fake-remote', '/v1', { baseUrl: 'http://example.com/v1' }),
  ]);
  await assert.rejects(
    generateText('fake-remote', [{ role: 'user', content: 'x' }]),
    isCode('ENDPOINT_INSECURE')
  );
  assert.equal(requests.length, 0);

  process.env.DEEPSEEK_API_KEY = 'fake-official-key';
  try {
    setRoutes([
      route('fake-borrow', '/ok', { credentialEnv: 'DEEPSEEK_API_KEY' }),
    ]);
    await assert.rejects(
      generateText('fake-borrow', [{ role: 'user', content: 'x' }]),
      isCode('CREDENTIAL_ENDPOINT_MISMATCH')
    );
    assert.equal(requests.length, 0);
  } finally {
    delete process.env.DEEPSEEK_API_KEY;
  }
});

test(
  'request and output size limits are enforced before/after the wire',
  { timeout: 10_000 },
  async () => {
    setRoutes([route('fake-ok', '/ok'), route('fake-huge', '/huge')]);

    const tooMany = Array.from(
      { length: BRAIN_LIMITS.maxMessages + 1 },
      () => ({ role: 'user', content: 'x' })
    );
    await assert.rejects(
      generateText('fake-ok', tooMany),
      isCode('MESSAGES_INVALID')
    );

    await assert.rejects(
      generateText('fake-ok', [
        { role: 'user', content: 'x'.repeat(BRAIN_LIMITS.maxMessageChars + 1) },
      ]),
      isCode('REQUEST_TOO_LARGE')
    );

    await assert.rejects(
      generateText('fake-ok', [{ role: 'user', content: 'x' }], {
        maxOutputTokens: BRAIN_LIMITS.maxOutputTokens + 1,
      }),
      isCode('OPTIONS_INVALID')
    );

    // 96k CJK characters are within the character cap but exceed the byte cap.
    await assert.rejects(
      generateText('fake-ok', [
        { role: 'user', content: '学'.repeat(BRAIN_LIMITS.maxMessageChars) },
        { role: 'user', content: '学'.repeat(BRAIN_LIMITS.maxMessageChars) },
        { role: 'user', content: '学'.repeat(BRAIN_LIMITS.maxMessageChars) },
      ]),
      isCode('REQUEST_TOO_LARGE')
    );

    assert.equal(requests.length, 0);

    await assert.rejects(
      generateText('fake-huge', [{ role: 'user', content: 'x' }]),
      isCode('RESPONSE_TOO_LARGE')
    );
    assert.equal(
      requests.filter((request) => request.path === '/huge/chat/completions').length,
      1
    );
  }
);

test(
  'runCouncil spends exactly two independent reviews plus one summary',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('wolf-a', '/a'),
      route('wolf-b', '/b'),
      route('judge', '/summary'),
    ]);

    const result = await runCouncil(
      ['wolf-a', 'wolf-b'],
      'judge',
      { question: '1+1 等于几？', answer: '2' }
    );

    assert.equal(result.ok, true);
    assert.equal(result.partial, false);
    assert.equal(result.status, 'complete');
    assert.equal(result.reviews.length, 2);
    assert.deepEqual(
      result.reviews.map((review) => review.routeId),
      ['wolf-a', 'wolf-b']
    );
    assert.ok(result.reviews.every((review) => review.ok));
    assert.equal(result.summary.text, 'summary-reply');
    assert.equal(result.summaryError, null);
    assert.deepEqual(result.budget, {
      ...COUNCIL_BUDGET,
      reviewRequests: 2,
      summaryRequests: 1,
      totalRequests: 3,
    });
    assert.equal(result.evidenceTruncated, false);

    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((request) => request.path).sort(),
      ['/a/chat/completions', '/b/chat/completions', '/summary/chat/completions']
    );

    const reviewA = requests.find((request) => request.path === '/a/chat/completions');
    assert.equal(reviewA.body.model, 'model-wolf-a');
    assert.match(reviewA.body.messages[0].content, /hint-wolf-a/);
    assert.match(reviewA.body.messages[0].content, /独立评审/);
    assert.match(reviewA.body.messages[1].content, /1\+1 等于几/);

    const summary = requests.find(
      (request) => request.path === '/summary/chat/completions'
    );
    assert.equal(summary.body.model, 'model-judge');
    const summaryPrompt = summary.body.messages
      .map((message) => message.content)
      .join('\n');
    assert.match(summaryPrompt, /a-reply/);
    assert.match(summaryPrompt, /b-reply/);
    assert.match(summaryPrompt, /1\+1 等于几/);
  }
);

test(
  'council keeps maximum-size evidence and review prompts under the per-message cap',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('long-a', '/long-a'),
      route('long-b', '/long-b'),
      route('judge', '/summary'),
    ]);

    const result = await runCouncil(
      ['long-a', 'long-b'],
      'judge',
      '证'.repeat(BRAIN_LIMITS.maxEvidenceChars)
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'complete');
    assert.equal(result.evidenceTruncated, false);

    const summary = requests.find(
      (request) => request.path === '/summary/chat/completions'
    );
    assert.ok(summary);
    for (const message of summary.body.messages) {
      assert.ok(
        message.content.length <= BRAIN_LIMITS.maxMessageChars,
        `summary message is ${message.content.length} chars`
      );
    }
    const summaryPrompt = summary.body.messages
      .map((message) => message.content)
      .join('\n');
    assert.match(summaryPrompt, /long-a-/);
    assert.match(summaryPrompt, /long-b-/);
  }
);

test(
  'one failed review still summarizes the successful one without a retry',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('wolf-ok', '/a'),
      route('wolf-bad', '/err'),
      route('judge', '/summary'),
    ]);

    const result = await runCouncil(['wolf-ok', 'wolf-bad'], 'judge', {
      question: 'q',
    });

    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.equal(result.status, 'partial');

    const failed = result.reviews.find((review) => review.routeId === 'wolf-bad');
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'HTTP_ERROR');
    assert.equal(failed.error.status, 500);
    assert.equal(result.summary.text, 'summary-reply');
    assert.equal(result.budget.reviewRequests, 2);
    assert.equal(result.budget.summaryRequests, 1);
    assert.equal(result.budget.totalRequests, 3);

    assert.equal(
      requests.filter((request) => request.path === '/err/chat/completions').length,
      1
    );
    const summary = requests.find(
      (request) => request.path === '/summary/chat/completions'
    );
    const prompt = summary.body.messages.map((message) => message.content).join('\n');
    assert.match(prompt, /a-reply/);
    assert.match(prompt, /本评审失败/);
    assert.equal(requests.length, 3);
  }
);

test(
  'a failed summary is reported as partial and is not retried on another route',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('wolf-a', '/a'),
      route('wolf-b', '/b'),
      route('judge', '/err'),
    ]);

    const result = await runCouncil(['wolf-a', 'wolf-b'], 'judge', {
      question: 'q',
    });

    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.equal(result.status, 'partial');
    assert.equal(result.summary, null);
    assert.equal(result.summaryError.code, 'HTTP_ERROR');
    assert.equal(result.summaryError.status, 500);
    assert.equal(result.budget.totalRequests, 3);

    assert.equal(requests.length, 3);
    assert.equal(
      requests.filter((request) => request.path === '/a/chat/completions').length,
      1
    );
    assert.equal(
      requests.filter((request) => request.path === '/b/chat/completions').length,
      1
    );
    assert.equal(
      requests.filter((request) => request.path === '/err/chat/completions').length,
      1
    );
  }
);

test(
  'when both reviews fail runCouncil does not spend the summary call',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('wolf-bad-1', '/err'),
      route('wolf-bad-2', '/err'),
      route('judge', '/summary'),
    ]);

    const result = await runCouncil(
      ['wolf-bad-1', 'wolf-bad-2'],
      'judge',
      { question: 'q' }
    );

    assert.equal(result.ok, false);
    assert.equal(result.partial, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.summary, null);
    assert.equal(result.summaryError.code, 'COUNCIL_NO_REVIEWS');
    assert.equal(result.budget.reviewRequests, 2);
    assert.equal(result.budget.summaryRequests, 0);
    assert.equal(result.budget.totalRequests, 2);

    assert.equal(requests.length, 2);
    assert.equal(
      requests.filter((request) => request.path === '/summary/chat/completions').length,
      0
    );
  }
);

test('council refuses anything but two distinct non-host review routes before calling out', async () => {
  setRoutes([
    route('wolf-a', '/a'),
    route('wolf-b', '/b'),
    route('judge', '/summary'),
  ]);

  await assert.rejects(
    runCouncil(['wolf-a'], 'judge', { question: 'q' }),
    isCode('COUNCIL_REVIEW_BUDGET')
  );
  await assert.rejects(
    runCouncil(['wolf-a', 'wolf-b', 'judge'], 'judge', { question: 'q' }),
    isCode('COUNCIL_REVIEW_BUDGET')
  );
  await assert.rejects(
    runCouncil(['wolf-a', 'wolf-a'], 'judge', { question: 'q' }),
    isCode('COUNCIL_REVIEW_DUPLICATE')
  );
  await assert.rejects(
    runCouncil(['wolf-a', 'wolf-b'], 'host', { question: 'q' }),
    isCode('HOST_ROUTE_NO_NETWORK')
  );
  await assert.rejects(
    runCouncil(['wolf-a', 'wolf-b'], 'judge', { question: 'q' }, { model: 'x' }),
    isCode('OPTIONS_INVALID')
  );

  assert.equal(requests.length, 0);
});

test(
  'caller abort during council cancels reviews and skips the summary call',
  { timeout: 10_000 },
  async () => {
    setRoutes([
      route('wolf-slow-a', '/slow'),
      route('wolf-slow-b', '/slow'),
      route('judge', '/summary'),
    ]);

    const controller = new AbortController();
    const pending = runCouncil(
      ['wolf-slow-a', 'wolf-slow-b'],
      'judge',
      { question: 'q' },
      { signal: controller.signal, timeoutMs: 2000 }
    );

    const deadline = Date.now() + 2000;
    while (requests.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requests.length, 2);
    controller.abort();

    await assert.rejects(pending, isCode('ABORTED'));
    assert.equal(
      requests.filter((request) => request.path === '/summary/chat/completions').length,
      0
    );
  }
);

test(
  'official DeepSeek is pinned to deepseek-flash on its canonical HTTPS endpoint',
  { timeout: 10_000 },
  async () => {
    process.env.DEEPSEEK_API_KEY = 'fake-deepseek-key';
    const calls = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'pong' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      const result = await generateText('dsh', [
        { role: 'user', content: 'ping' },
      ]);

      assert.equal(result.text, 'pong');
      assert.equal(result.model, 'deepseek-flash');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
      assert.equal(calls[0].init.redirect, 'manual');
      assert.equal(
        calls[0].init.headers.authorization,
        'Bearer fake-deepseek-key'
      );
      assert.equal(calls[0].body.model, 'deepseek-flash');

      await assert.rejects(
        generateText(
          'dsh',
          [{ role: 'user', content: 'ping' }],
          { model: 'deepseek-chat' }
        ),
        isCode('MODEL_PINNED')
      );
      assert.equal(calls.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.DEEPSEEK_API_KEY;
    }
  }
);

test('unavailable routes and unknown ids fail closed without network', async () => {
  setRoutes([route('fake-ok', '/ok')]);
  delete process.env.BRAIN_TEST_KEY;

  await assert.rejects(
    generateText('fake-ok', [{ role: 'user', content: 'x' }]),
    isCode('ROUTE_UNAVAILABLE')
  );
  await assert.rejects(
    generateText('nope', [{ role: 'user', content: 'x' }]),
    isCode('ROUTE_UNKNOWN')
  );
  assert.equal(requests.length, 0);
});
