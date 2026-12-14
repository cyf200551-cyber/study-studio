/**
 * Study Studio — Server-side brain provider.
 *
 * Real OpenAI-compatible HTTP calls for explicitly chosen, non-host model
 * routes. Security rules enforced here:
 *
 * - Credentials are bound to trusted endpoints. Built-in route ids always use
 *   their canonical HTTPS endpoint; a custom route's baseUrl comes from the
 *   server-side STUDY_MODEL_ROUTES registry, never from function arguments.
 * - HTTPS is required except for HTTP loopback endpoints (local model servers).
 * - Redirects are never followed, so an Authorization header can never be
 *   forwarded to a redirect target.
 * - Requests, responses, message counts, output tokens and timeouts are capped.
 * - Caller AbortSignal is honored alongside a per-request timeout.
 * - The host route is never dialed. There is no automatic provider fallback.
 *
 * The four-wolf/council budget is fixed: two independent reviews plus one
 * summary. A failed review is reported as a partial failure; it is never
 * silently retried on another route, and the summary is skipped when both
 * reviews fail.
 */

import { getModelRoute } from './model-routes.mjs';

export const OFFICIAL_DEEPSEEK_MODEL = 'deepseek-flash';

export const BRAIN_LIMITS = Object.freeze({
  maxMessages: 64,
  maxMessageChars: 32_000,
  maxTotalMessageChars: 96_000,
  maxRequestBytes: 256 * 1024,
  maxResponseBytes: 1024 * 1024,
  maxErrorBodyBytes: 16 * 1024,
  defaultMaxOutputTokens: 1024,
  maxOutputTokens: 4096,
  defaultTimeoutMs: 45_000,
  maxTimeoutMs: 120_000,
  maxCredentialChars: 4096,
  maxModelChars: 120,
  maxEvidenceChars: 16_000,
  maxReviewCharsInSummary: 8_000,
});

export const COUNCIL_BUDGET = Object.freeze({
  reviewCalls: 2,
  summaryCalls: 1,
  maxTotalCalls: 3,
  retries: 0,
});

const OFFICIAL_ENDPOINTS = Object.freeze({
  dsh: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  kimi: 'https://api.moonshot.cn/v1',
});

const OFFICIAL_ENDPOINTS_BY_CREDENTIAL = Object.freeze({
  DEEPSEEK_API_KEY: OFFICIAL_ENDPOINTS.dsh,
  DASHSCOPE_API_KEY: OFFICIAL_ENDPOINTS.qwen,
  GLM_API_KEY: OFFICIAL_ENDPOINTS.glm,
  MOONSHOT_API_KEY: OFFICIAL_ENDPOINTS.kimi,
});

const OFFICIAL_CREDENTIAL_ORIGINS = Object.freeze({
  DEEPSEEK_API_KEY: 'https://api.deepseek.com',
  DASHSCOPE_API_KEY: 'https://dashscope.aliyuncs.com',
  GLM_API_KEY: 'https://open.bigmodel.cn',
  MOONSHOT_API_KEY: 'https://api.moonshot.cn',
});

const REVIEW_ANGLES = Object.freeze([
  '正确性、事实依据与推理链',
  '反例、边界条件与可执行性',
]);

export class BrainProviderError extends Error {
  constructor(code, message, { status = null } = {}) {
    super(message);
    this.name = 'BrainProviderError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, extra) {
  return new BrainProviderError(code, message, extra);
}

function safeText(value, max = 300) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function redact(value, secret) {
  let text = String(value == null ? '' : value);
  if (secret) text = text.split(secret).join('[redacted]');
  return text;
}

function normalizeRouteId(routeId) {
  if (typeof routeId !== 'string' || !routeId.trim()) {
    throw fail('ROUTE_REQUIRED', '必须显式选择非 host 模型路由。');
  }
  const id = routeId.trim();
  if (id.length > 64 || !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) {
    throw fail('ROUTE_INVALID', `模型路由 ID 非法：${safeText(routeId, 32) || '（空）'}`);
  }
  return id;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const parts = host.split('.');
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

function parseBaseUrl(raw, routeId) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    throw fail('ENDPOINT_REQUIRED', `模型路由「${routeId}」缺少服务端 baseUrl。`);
  }
  if (value.length > 2000) {
    throw fail('ENDPOINT_INVALID', `模型路由「${routeId}」的 baseUrl 过长。`);
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail('ENDPOINT_INVALID', `模型路由「${routeId}」的 baseUrl 不是合法 URL。`);
  }

  if (url.username || url.password) {
    throw fail('ENDPOINT_INVALID', `模型路由「${routeId}」的 baseUrl 不允许包含用户名或密码。`);
  }
  if (url.search || url.hash) {
    throw fail('ENDPOINT_INVALID', `模型路由「${routeId}」的 baseUrl 不允许包含查询参数或片段。`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw fail(
      'ENDPOINT_INSECURE',
      `模型路由「${routeId}」的端点必须使用 HTTPS；仅 loopback 地址允许 HTTP。`
    );
  }
  if (!url.hostname) {
    throw fail('ENDPOINT_INVALID', `模型路由「${routeId}」的 baseUrl 缺少主机名。`);
  }
  return url;
}

function buildChatCompletionsUrl(base) {
  const url = new URL(base.href);
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!/\/chat\/completions$/.test(pathname)) pathname += '/chat/completions';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url.href;
}

function readRawCustomRoute(id, env) {
  const raw = env.STUDY_MODEL_ROUTES;
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return (
    parsed.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        String(item.id || '').trim().toLowerCase() === id
    ) || null
  );
}

function resolveEndpoint(route, env) {
  const builtin = OFFICIAL_ENDPOINTS[route.id];
  if (builtin) return parseBaseUrl(builtin, route.id);

  if (route.custom === false) {
    const byCredential =
      route.credentialEnv && OFFICIAL_ENDPOINTS_BY_CREDENTIAL[route.credentialEnv];
    if (byCredential) return parseBaseUrl(byCredential, route.id);
    throw fail('ENDPOINT_UNTRUSTED', `内置模型路由「${route.id}」没有受信端点，拒绝发起请求。`);
  }

  const raw = readRawCustomRoute(route.id, env);
  const configured =
    typeof route.baseUrl === 'string' && route.baseUrl.trim()
      ? route.baseUrl
      : raw?.baseUrl;
  if (!configured) {
    throw fail('ENDPOINT_REQUIRED', `自定义模型路由「${route.id}」缺少服务端 baseUrl。`);
  }
  return parseBaseUrl(configured, route.id);
}

function resolveCredential(route, endpoint, env) {
  const envName = route.credentialEnv ? String(route.credentialEnv).trim() : '';
  if (!envName) {
    if (!isLoopbackHost(endpoint.hostname)) {
      throw fail('CREDENTIAL_MISSING', `模型路由「${route.id}」连接非 loopback 端点但没有配置凭据。`);
    }
    return null;
  }

  if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(envName)) {
    throw fail('CREDENTIAL_INVALID', `模型路由「${route.id}」的凭据环境变量名非法。`);
  }

  const value = env[envName];
  if (typeof value !== 'string' || !value.trim()) {
    throw fail('CREDENTIAL_MISSING', `模型路由「${route.id}」未设置 ${envName}。`);
  }
  const key = value.trim();
  if (key.length > BRAIN_LIMITS.maxCredentialChars || /[\r\n\0]/.test(key)) {
    throw fail('CREDENTIAL_INVALID', `模型路由「${route.id}」的凭据格式非法。`);
  }
  return key;
}

function resolveModel(route, endpoint, requestedModel) {
  const pinned = route.id === 'dsh' || String(endpoint.hostname).toLowerCase() === 'api.deepseek.com';
  if (pinned) {
    if (requestedModel && requestedModel !== OFFICIAL_DEEPSEEK_MODEL) {
      throw fail(
        'MODEL_PINNED',
        `官方 DeepSeek 路由固定使用 ${OFFICIAL_DEEPSEEK_MODEL}，不允许改为 ${safeText(requestedModel, 120)}。`
      );
    }
    return OFFICIAL_DEEPSEEK_MODEL;
  }

  const model = requestedModel || String(route.model || '').trim();
  if (!model) {
    throw fail('MODEL_REQUIRED', `模型路由「${route.id}」没有配置 model。`);
  }
  if (model.length > BRAIN_LIMITS.maxModelChars || /[\u0000-\u001f\u007f]/.test(model)) {
    throw fail('MODEL_INVALID', `模型路由「${route.id}」的 model 名称非法。`);
  }
  return model;
}

function resolveRouteSpec(routeId, requestedModel = null, env = process.env) {
  const id = normalizeRouteId(routeId);
  const route = getModelRoute(id, env);
  if (!route) {
    throw fail('ROUTE_UNKNOWN', `未知模型路由：${id}`);
  }
  if (route.kind === 'host' || route.id === 'host') {
    throw fail('HOST_ROUTE_NO_NETWORK', 'host 路由由当前宿主直接完成，brain-provider 不会发起网络请求。');
  }
  if (route.available === false) {
    const reason = safeText(route.unavailableReason, 160);
    throw fail(
      'ROUTE_UNAVAILABLE',
      `模型路由「${safeText(route.label || id, 80)}」不可用${reason ? `：${reason}` : ''}`
    );
  }

  const endpoint = resolveEndpoint(route, env);
  const credentialEnv = route.credentialEnv ? String(route.credentialEnv).trim() : null;
  const officialOrigin = credentialEnv ? OFFICIAL_CREDENTIAL_ORIGINS[credentialEnv] : null;

  // An official vendor key may only be sent to that vendor's canonical origin.
  if (route.custom !== false && officialOrigin && endpoint.origin !== officialOrigin) {
    throw fail(
      'CREDENTIAL_ENDPOINT_MISMATCH',
      `模型路由「${id}」试图把官方凭据 ${credentialEnv} 发送到非官方端点，已拒绝。`
    );
  }

  const apiKey = resolveCredential(route, endpoint, env);
  return {
    route,
    routeId: id,
    label: safeText(route.label || id, 80) || id,
    endpoint,
    url: buildChatCompletionsUrl(endpoint),
    apiKey,
    model: resolveModel(route, endpoint, requestedModel),
  };
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    throw fail('ABORTED', '模型请求已被调用方取消。');
  }
}

function normalizeOptions(options) {
  if (options === undefined || options === null) options = {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw fail('OPTIONS_INVALID', 'options 必须是对象。');
  }

  const signal = options.signal == null ? null : options.signal;
  if (
    signal &&
    (typeof signal !== 'object' ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')
  ) {
    throw fail('OPTIONS_INVALID', 'options.signal 必须是 AbortSignal。');
  }

  const timeoutMs =
    options.timeoutMs === undefined ? BRAIN_LIMITS.defaultTimeoutMs : options.timeoutMs;
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > BRAIN_LIMITS.maxTimeoutMs
  ) {
    throw fail(
      'OPTIONS_INVALID',
      `options.timeoutMs 必须是 1–${BRAIN_LIMITS.maxTimeoutMs} 的整数。`
    );
  }

  const rawMaxTokens =
    options.maxOutputTokens !== undefined ? options.maxOutputTokens : options.max_tokens;
  const maxOutputTokens =
    rawMaxTokens === undefined ? BRAIN_LIMITS.defaultMaxOutputTokens : rawMaxTokens;
  if (
    typeof maxOutputTokens !== 'number' ||
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > BRAIN_LIMITS.maxOutputTokens
  ) {
    throw fail(
      'OPTIONS_INVALID',
      `输出 token 上限必须是 1–${BRAIN_LIMITS.maxOutputTokens} 的整数。`
    );
  }

  const temperature = options.temperature;
  if (
    temperature !== undefined &&
    (typeof temperature !== 'number' ||
      !Number.isFinite(temperature) ||
      temperature < 0 ||
      temperature > 2)
  ) {
    throw fail('OPTIONS_INVALID', 'options.temperature 必须是 0–2 的数字。');
  }

  let model = options.model;
  if (model === undefined || model === null || model === '') {
    model = null;
  } else if (typeof model !== 'string') {
    throw fail('OPTIONS_INVALID', 'options.model 必须是字符串。');
  } else {
    model = model.trim();
    if (!model) {
      model = null;
    } else if (model.length > BRAIN_LIMITS.maxModelChars || /[\u0000-\u001f\u007f]/.test(model)) {
      throw fail('OPTIONS_INVALID', 'options.model 名称非法。');
    }
  }

  return { signal, timeoutMs, maxOutputTokens, temperature, model };
}

function normalizeMessageContent(content) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        text += `${text ? '\n' : ''}${part}`;
        continue;
      }
      if (
        part &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        (part.type === undefined || part.type === 'text') &&
        typeof part.text === 'string'
      ) {
        text += `${text ? '\n' : ''}${part.text}`;
        continue;
      }
      throw fail(
        'MESSAGES_INVALID',
        'messages.content 只支持文本字符串或 text 片段，不允许图片/工具内容。'
      );
    }
  } else {
    throw fail('MESSAGES_INVALID', 'messages.content 必须是字符串或 text 片段数组。');
  }

  if (!text.trim()) {
    throw fail('MESSAGES_INVALID', 'messages.content 不能为空。');
  }
  if (text.length > BRAIN_LIMITS.maxMessageChars) {
    throw fail(
      'REQUEST_TOO_LARGE',
      `单条消息超过 ${BRAIN_LIMITS.maxMessageChars} 字符上限。`
    );
  }
  return text;
}

function normalizeMessages(messages) {
  if (
    !Array.isArray(messages) ||
    messages.length < 1 ||
    messages.length > BRAIN_LIMITS.maxMessages
  ) {
    throw fail(
      'MESSAGES_INVALID',
      `messages 必须是 1–${BRAIN_LIMITS.maxMessages} 条消息的数组。`
    );
  }

  const normalized = [];
  let totalChars = 0;
  let hasUser = false;

  for (const item of messages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw fail('MESSAGES_INVALID', 'messages 的每一项都必须是 { role, content } 对象。');
    }
    const role = typeof item.role === 'string' ? item.role : '';
    if (!['system', 'user', 'assistant'].includes(role)) {
      throw fail('MESSAGES_INVALID', 'messages.role 只支持 system / user / assistant。');
    }
    if (role === 'user') hasUser = true;
    const content = normalizeMessageContent(item.content);
    totalChars += content.length;
    if (totalChars > BRAIN_LIMITS.maxTotalMessageChars) {
      throw fail(
        'REQUEST_TOO_LARGE',
        `全部消息合计超过 ${BRAIN_LIMITS.maxTotalMessageChars} 字符上限。`
      );
    }
    normalized.push({ role, content });
  }

  if (!hasUser) {
    throw fail('MESSAGES_INVALID', 'messages 至少需要一条 user 消息。');
  }
  return normalized;
}

function buildRequestBody(spec, messages, options) {
  const payload = {
    model: spec.model,
    messages,
    max_tokens: options.maxOutputTokens,
    stream: false,
  };
  if (options.temperature !== undefined) payload.temperature = options.temperature;

  let body;
  try {
    body = JSON.stringify(payload);
  } catch {
    throw fail('REQUEST_INVALID', '请求体无法序列化为 JSON。');
  }
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > BRAIN_LIMITS.maxRequestBytes) {
    throw fail(
      'REQUEST_TOO_LARGE',
      `请求体 ${bytes} 字节，超过 ${BRAIN_LIMITS.maxRequestBytes} 字节上限。`
    );
  }
  return body;
}

function buildHeaders(spec) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'study-studio-brain/1.0',
  };
  if (spec.apiKey) headers.authorization = `Bearer ${spec.apiKey}`;
  return headers;
}

async function readBodyLimited(response, limit) {
  const lengthHeader = response.headers?.get?.('content-length');
  if (lengthHeader != null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > limit) {
      throw fail('RESPONSE_TOO_LARGE', `模型响应超过 ${limit} 字节上限。`);
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw fail('RESPONSE_TOO_LARGE', `模型响应超过 ${limit} 字节上限。`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > limit) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors; the size violation is what matters.
        }
        throw fail('RESPONSE_TOO_LARGE', `模型响应超过 ${limit} 字节上限。`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already be cancelled/errored.
    }
  }
}

function providerErrorMessage(value) {
  let obj = value;
  if (typeof value === 'string') {
    try {
      obj = JSON.parse(value);
    } catch {
      return '';
    }
  }
  const message = obj?.error?.message || obj?.message || obj?.error;
  return typeof message === 'string' ? message : '';
}

function mapRequestFailure(error, { timedOut, external, apiKey }) {
  if (error instanceof BrainProviderError) return error;
  if (timedOut) return fail('TIMEOUT', '模型请求超时。');
  if (external?.aborted) return fail('ABORTED', '模型请求已被调用方取消。');
  const detail = safeText(
    redact(error?.cause?.message || error?.message || '网络错误', apiKey),
    200
  );
  return fail('NETWORK_ERROR', `模型请求失败：${detail}`);
}

function normalizeUsage(raw) {
  const read = (key) =>
    raw && typeof raw === 'object' && Number.isFinite(raw[key]) && raw[key] >= 0
      ? Math.floor(raw[key])
      : null;
  return {
    promptTokens: read('prompt_tokens'),
    completionTokens: read('completion_tokens'),
    totalTokens: read('total_tokens'),
  };
}

function extractResponseText(json) {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

async function performRequest(spec, body, options) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const external = options.signal;
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  let timedOut = false;
  let timer = null;

  try {
    if (external?.aborted) throw fail('ABORTED', '模型请求已被调用方取消。');
    if (external) external.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) controller.abort();
    }, options.timeoutMs);
    timer.unref?.();

    let response;
    try {
      if (typeof globalThis.fetch !== 'function') {
        throw fail('NETWORK_ERROR', '当前 Node.js 运行时不支持 fetch。');
      }
      response = await globalThis.fetch(spec.url, {
        method: 'POST',
        headers: buildHeaders(spec),
        body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      throw mapRequestFailure(error, { timedOut, external, apiKey: spec.apiKey });
    }

    // Never follow a redirect: doing so would replay the Authorization header
    // against a different origin. Node returns the 3xx response for manual mode.
    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw fail(
        'REDIRECT_BLOCKED',
        `模型接口返回重定向（HTTP ${response.status}），已拒绝携带凭据跟随。`
      );
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = await readBodyLimited(response, BRAIN_LIMITS.maxErrorBodyBytes);
      } catch (error) {
        if (!(error instanceof BrainProviderError && error.code === 'RESPONSE_TOO_LARGE')) {
          throw error;
        }
      }
      const providerMessage = safeText(
        redact(providerErrorMessage(detail), spec.apiKey),
        300
      );
      throw fail(
        'HTTP_ERROR',
        `模型接口返回 HTTP ${response.status}${providerMessage ? `：${providerMessage}` : ''}`,
        { status: response.status }
      );
    }

    const text = await readBodyLimited(response, BRAIN_LIMITS.maxResponseBytes);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw fail('INVALID_RESPONSE', '模型接口返回的不是合法 JSON。');
    }

    if (json?.error) {
      const providerMessage = safeText(
        redact(providerErrorMessage(json), spec.apiKey),
        300
      );
      throw fail(
        'UPSTREAM_ERROR',
        `模型服务返回错误${providerMessage ? `：${providerMessage}` : ''}`
      );
    }
    if (!Array.isArray(json?.choices) || json.choices.length === 0) {
      throw fail('INVALID_RESPONSE', '模型接口返回缺少 choices。');
    }

    const content = extractResponseText(json);
    if (!content) {
      throw fail('INVALID_RESPONSE', '模型接口返回了空内容。');
    }

    const choice = json.choices[0];
    return {
      text: content,
      routeId: spec.routeId,
      label: spec.label,
      model: spec.model,
      usage: normalizeUsage(json.usage),
      finishReason:
        typeof choice.finish_reason === 'string'
          ? safeText(choice.finish_reason, 40)
          : null,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (error instanceof BrainProviderError) throw error;
    throw mapRequestFailure(error, { timedOut, external, apiKey: spec.apiKey });
  } finally {
    if (timer) clearTimeout(timer);
    if (external) external.removeEventListener('abort', onAbort);
  }
}

async function generateWithSpec(spec, messages, options) {
  assertNotAborted(options.signal);
  const normalized = normalizeMessages(messages);
  const body = buildRequestBody(spec, normalized, options);
  return performRequest(spec, body, options);
}

/**
 * Call one explicitly selected, non-host OpenAI-compatible route.
 *
 * @param {string} routeId
 * @param {Array<{role:'system'|'user'|'assistant', content:string}>} messages
 * @param {{signal?:AbortSignal, timeoutMs?:number, maxOutputTokens?:number,
 *          max_tokens?:number, temperature?:number, model?:string}} [options]
 * @returns {Promise<{text:string, routeId:string, label:string, model:string,
 *   usage:{promptTokens:number|null, completionTokens:number|null,
 *          totalTokens:number|null}, finishReason:string|null, durationMs:number}>}
 */
export async function generateText(routeId, messages, options = undefined) {
  const normalizedOptions = normalizeOptions(options);
  assertNotAborted(normalizedOptions.signal);
  const spec = resolveRouteSpec(routeId, normalizedOptions.model);
  return generateWithSpec(spec, messages, normalizedOptions);
}

function normalizeReviewRouteIds(reviewRouteIds) {
  if (!Array.isArray(reviewRouteIds)) {
    throw fail(
      'COUNCIL_REVIEW_BUDGET',
      `独立评审预算固定为 ${COUNCIL_BUDGET.reviewCalls} 个路由。`
    );
  }
  if (reviewRouteIds.length !== COUNCIL_BUDGET.reviewCalls) {
    throw fail(
      'COUNCIL_REVIEW_BUDGET',
      `独立评审预算固定为 ${COUNCIL_BUDGET.reviewCalls} 个，收到 ${reviewRouteIds.length} 个。`
    );
  }
  const ids = reviewRouteIds.map((id) => normalizeRouteId(id));
  if (new Set(ids).size !== ids.length) {
    throw fail('COUNCIL_REVIEW_DUPLICATE', '两个独立评审必须使用不同路由。');
  }
  return ids;
}

function normalizeEvidence(evidence) {
  let text = '';
  if (typeof evidence === 'string') {
    text = evidence.trim();
  } else if (evidence && typeof evidence === 'object') {
    try {
      text = JSON.stringify(evidence, null, 2);
    } catch {
      throw fail('EVIDENCE_INVALID', 'evidence 无法序列化为 JSON。');
    }
  } else {
    throw fail('EVIDENCE_REQUIRED', 'runCouncil 需要 evidence（字符串或对象）。');
  }

  if (!text || !text.trim()) {
    throw fail('EVIDENCE_REQUIRED', 'runCouncil 的 evidence 不能为空。');
  }
  const truncated = text.length > BRAIN_LIMITS.maxEvidenceChars;
  return {
    text: truncated
      ? `${text.slice(0, BRAIN_LIMITS.maxEvidenceChars)}\n…（证据过长，已截断）`
      : text,
    truncated,
  };
}

function clipText(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
}

function buildReviewMessages(spec, evidenceText, index) {
  const angle = REVIEW_ANGLES[index] || REVIEW_ANGLES[0];
  const hint = String(spec.route.systemHint || '').trim();
  const system = [
    hint || '你是 Study Studio 的独立评审导师。',
    '',
    `【独立评审 ${index + 1}】评审角度：${angle}。`,
    '只依据用户给出的证据判断，不要假设另一位评审的结论，也不要引入证据之外的事实。',
    '输出四段：一句话结论；依据；漏洞或反例；一个最小可执行改进动作。',
    '用中文纯文本输出，不要 Markdown 代码围栏。',
  ].join('\n');
  const user = [
    '【待评审证据】',
    evidenceText,
    '',
    '【本次任务】',
    '请独立完成审阅。若证据不足，直接指出还缺什么，不要编造。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function buildSummaryMessages(spec, evidenceText, reviews) {
  const hint = String(spec.route.systemHint || '').trim();
  const system = [
    hint || '你是 Study Studio 的评审汇总导师。',
    '',
    '【评审汇总】',
    '只使用原始证据和下面列出的独立评审内容，不得引入未出现的事实，不得假装失败评审有结论。',
    '输出：最终结论；共识；分歧与遗漏；下一步最小动作。用中文纯文本。',
  ].join('\n');

  // Keep evidence and reviews in separate user messages so that a maximum-size
  // evidence blob plus two maximum-size reviews still fits the per-message cap.
  const reviewParts = [];
  for (const review of reviews) {
    const label = `【独立评审 ${review.index + 1} · ${review.label}】`;
    if (review.ok) {
      reviewParts.push(
        label,
        clipText(review.text, BRAIN_LIMITS.maxReviewCharsInSummary)
      );
    } else {
      reviewParts.push(
        label,
        `（本评审失败：${review.error?.message || '未知错误'}。不要编造其结论。）`
      );
    }
  }
  reviewParts.push('【汇总任务】', '比较以上评审，给出最终结论与最小下一步。');

  return [
    { role: 'system', content: system },
    { role: 'user', content: `【原始证据】\n\n${evidenceText}` },
    { role: 'user', content: reviewParts.join('\n\n') },
  ];
}

function toPublicError(error) {
  if (error instanceof BrainProviderError) {
    return {
      code: error.code,
      message: safeText(error.message, 500),
      ...(error.status == null ? {} : { status: error.status }),
    };
  }
  return { code: 'INTERNAL_ERROR', message: '模型请求失败（内部错误）。' };
}

/**
 * Run exactly two independent reviewer calls plus one summary call.
 *
 * Input/configuration errors throw. Runtime model failures are returned in the
 * result so callers can render partial results. Failed reviewer routes are
 * never retried and never replaced by another provider. The summary is skipped
 * when no review succeeds.
 *
 * @param {[string,string]} reviewRouteIds two distinct non-host route ids
 * @param {string} summaryRouteId non-host route id
 * @param {string|object} evidence evidence shown to every reviewer
 * @param {{signal?:AbortSignal, timeoutMs?:number, maxOutputTokens?:number,
 *          max_tokens?:number, temperature?:number}} [options]
 * @returns {Promise<{ok:boolean, partial:boolean,
 *   status:'complete'|'partial'|'failed',
 *   budget:{reviewCalls:number, summaryCalls:number, maxTotalCalls:number,
 *           retries:number, reviewRequests:number, summaryRequests:number,
 *           totalRequests:number},
 *   reviews:Array<object>, summary:object|null,
 *   summaryError:{code:string,message:string,status?:number}|null,
 *   evidenceChars:number, evidenceTruncated:boolean, durationMs:number}>}
 */
export async function runCouncil(
  reviewRouteIds,
  summaryRouteId,
  evidence,
  options = undefined
) {
  const normalizedOptions = normalizeOptions(options);
  assertNotAborted(normalizedOptions.signal);
  if (normalizedOptions.model) {
    throw fail(
      'OPTIONS_INVALID',
      'runCouncil 不支持统一 model 覆盖；每条路由使用各自配置的 model。'
    );
  }

  const ids = normalizeReviewRouteIds(reviewRouteIds);
  const summaryId = normalizeRouteId(summaryRouteId);

  // Preflight every route before spending any review call.
  const reviewSpecs = ids.map((id) => resolveRouteSpec(id));
  const summarySpec = resolveRouteSpec(summaryId);
  const normalizedEvidence = normalizeEvidence(evidence);

  const startedAt = Date.now();
  const reviewRuns = reviewSpecs.map((spec, index) => {
    const reviewStartedAt = Date.now();
    return generateWithSpec(
      spec,
      buildReviewMessages(spec, normalizedEvidence.text, index),
      normalizedOptions
    ).then(
      (result) => ({
        index,
        routeId: spec.routeId,
        label: spec.label,
        model: spec.model,
        angle: REVIEW_ANGLES[index] || REVIEW_ANGLES[0],
        ok: true,
        text: result.text,
        usage: result.usage,
        finishReason: result.finishReason,
        durationMs: result.durationMs,
        error: null,
      }),
      (error) => ({
        index,
        routeId: spec.routeId,
        label: spec.label,
        model: spec.model,
        angle: REVIEW_ANGLES[index] || REVIEW_ANGLES[0],
        ok: false,
        text: '',
        usage: null,
        finishReason: null,
        durationMs: Date.now() - reviewStartedAt,
        error: toPublicError(error),
      })
    );
  });

  const reviews = await Promise.all(reviewRuns);
  if (normalizedOptions.signal?.aborted) {
    throw fail('ABORTED', '模型请求已被调用方取消。');
  }

  const successes = reviews.filter((review) => review.ok);
  let summary = null;
  let summaryError = null;

  if (successes.length > 0) {
    try {
      summary = await generateWithSpec(
        summarySpec,
        buildSummaryMessages(summarySpec, normalizedEvidence.text, reviews),
        normalizedOptions
      );
    } catch (error) {
      if (normalizedOptions.signal?.aborted) {
        throw fail('ABORTED', '模型请求已被调用方取消。');
      }
      summaryError = toPublicError(error);
    }
  } else {
    summaryError = {
      code: 'COUNCIL_NO_REVIEWS',
      message: '两次独立评审均失败，未发起汇总请求。',
    };
  }

  const allReviewsOk = reviews.every((review) => review.ok);
  const ok = allReviewsOk && summary !== null;
  const summaryRequests = successes.length > 0 ? 1 : 0;

  return {
    ok,
    partial: !ok && successes.length > 0,
    status: ok ? 'complete' : successes.length > 0 ? 'partial' : 'failed',
    budget: {
      ...COUNCIL_BUDGET,
      reviewRequests: reviews.length,
      summaryRequests,
      totalRequests: reviews.length + summaryRequests,
    },
    reviews,
    summary,
    summaryError,
    evidenceChars: normalizedEvidence.text.length,
    evidenceTruncated: normalizedEvidence.truncated,
    durationMs: Date.now() - startedAt,
  };
}
