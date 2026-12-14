/**
 * Study Studio — High-level AI actions behind explicit user clicks.
 *
 * This module is the only place that turns a UI action into a real outbound
 * model request. Every call:
 * - resolves the route alias against the server-side registry (never a URL or
 *   key supplied by the page),
 * - persists a turn before dialing, so host fallback and browser manual fill
 *   share the same ledger,
 * - runs through the cancellable/idempotent RunManager,
 * - never retries on, or silently switches to, another route.
 */

import { generateText, runCouncil } from './brain-provider.mjs';
import { getModelRoute } from './model-routes.mjs';
import { fingerprint } from './turns.mjs';
import { findLessonInState } from './store.mjs';
import { RunError, runtimeRuns } from './runs.mjs';

export const MAX_TIMEOUT_MS = 120_000;

function clean(value, max) {
  return String(value == null ? '' : value)
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, max);
}

export function normalizeTimeout(value, fallback = 45_000) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_TIMEOUT_MS) {
    throw new RunError(
      'TIMEOUT_INVALID',
      `timeoutMs 必须是 1–${MAX_TIMEOUT_MS} 的整数。`
    );
  }
  return number;
}

function routeFor(routeId) {
  const id = clean(routeId, 64);
  if (!id) throw new RunError('ROUTE_REQUIRED', '必须显式指定模型路由别名。');
  const route = getModelRoute(id);
  if (!route) throw new RunError('ROUTE_UNKNOWN', `未知模型路由：${id}`);
  if (!route.available) {
    throw new RunError(
      'ROUTE_UNAVAILABLE',
      `模型路由「${route.label}」不可用${route.unavailableReason ? `：${route.unavailableReason}` : ''}`
    );
  }
  return route;
}

function apiRouteFor(routeId) {
  const route = routeFor(routeId);
  if (route.kind === 'host' || route.id === 'host') {
    throw new RunError(
      'HOST_ROUTE_TASK_ONLY',
      'host 路由没有可拨号的端点；请生成带 turnId 的宿主任务，由宿主完成后再提交。'
    );
  }
  return route;
}

function publicRoute(route) {
  return {
    id: route.id,
    label: route.label,
    icon: route.icon,
    model: route.model,
    kind: route.kind,
  };
}

function lessonSnapshot(store, lessonId) {
  const target = clean(lessonId, 160) || store.state?.focus?.lessonId || null;
  const found = target ? findLessonInState(store.state, target) : null;
  if (!found) {
    return {
      lessonId: target,
      courseTitle: '',
      lessonTitle: '',
      summary: '',
      body: '',
      weakest: '',
      memory: clean(store.state?.memoryGlobal, 800),
    };
  }
  const { course, lesson } = found;
  let weakest = null;
  for (const [index, concept] of (lesson.concepts || []).entries()) {
    const mastery = Number(lesson.conceptMastery?.[String(index)] ?? 0);
    if (!weakest || mastery < weakest.mastery) {
      weakest = { title: concept.title, mastery };
    }
  }
  return {
    lessonId: lesson.id,
    courseTitle: course.title || '',
    lessonTitle: lesson.title || '',
    summary: clean(lesson.summary, 1200),
    body: clean(lesson.body, 1600),
    weakest: weakest?.title || '',
    memory: clean(store.state?.memoryGlobal, 800),
  };
}

function lessonLines(context) {
  if (!context?.lessonId) return ['课时：未绑定（按用户问题作答）'];
  return [
    `课程：${context.courseTitle || '未命名课程'} / ${context.lessonTitle || context.lessonId}`,
    ...(context.summary ? [`课时总结：${context.summary}`] : []),
    ...(context.body ? [`课时正文摘录：${context.body}`] : []),
    ...(context.weakest ? [`当前最弱概念：${context.weakest}`] : []),
    ...(context.memory ? [`学习者长期记忆：${context.memory}`] : []),
  ];
}

export function buildLearningPrompt({ route, store, lessonId, question }) {
  const context = lessonSnapshot(store, lessonId);
  return [
    `【学习问答 · 显式路由 ${route.label}${route.model ? ` · ${route.model}` : ''}】`,
    ...lessonLines(context),
    '',
    `学习者的问题：${clean(question, 4000)}`,
    '',
    '请按 Study Studio 四段式教法作答：',
    '1. 先给一句话结论；2. 用最小例子讲清一个因果；3. 给一个可验证的变体检验题；4. 指出最常见的卡点。',
    '只依据课时上下文与问题本身，不要编造未给出的事实。用中文纯文本输出。',
  ].join('\n');
}

export function buildInterviewPrompt({ route, store, lessonId, question, answer, track }) {
  const context = lessonSnapshot(store, lessonId);
  const trackLabel = track === 'fde' ? 'FDE / 应用开发' : 'AI 售前 / 实施';
  return [
    `【综合面试 · 文字作答 · 显式路由 ${route.label}${route.model ? ` · ${route.model}` : ''}】`,
    `练习线：${trackLabel}`,
    ...lessonLines(context),
    '',
    `面试题：${clean(question, 4000)}`,
    `我的作答：${clean(answer, 8000)}`,
    '',
    '请以严格但具体的面试官标准反馈：',
    '1. 先给 0–10 分与一句话结论；2. 指出答对的点；3. 指出一个最关键的事实/因果/成本漏洞；',
    '4. 给一个最小改进动作；5. 如果需要，追问一道最小检验题。',
    '不要编造我的经历，也不要替我 invent 事实。用中文纯文本输出。',
  ].join('\n');
}

function buildMessages(route, prompt) {
  return [
    {
      role: 'system',
      content:
        clean(route.systemHint, 500) ||
        '你是 Study Studio 的导师。结论先行，只讲清一个点，并给可验证的下一步。',
    },
    { role: 'user', content: prompt },
  ];
}

export function buildHostTask(turn) {
  if (!turn) return '';
  return [
    `【Study Studio 宿主任务 · ${turn.id}】`,
    `路由：${turn.routeLabel}${turn.model ? ` · ${turn.model}` : ''}`,
    `课时：${turn.lessonId || '未绑定'}`,
    `当前版本：revision=${turn.revision ?? 0}`,
    '',
    turn.prompt,
    '',
    '完成后把结果回填到 Study Studio：',
    `study_submit_turn({ turnId: "${turn.id}", expectedRevision: ${turn.revision ?? 0}, idempotencyKey: "submit:${turn.id}", result: { text: "你的完整回答", verdict: "一句话结论", score: 0 } })`,
    '若宿主没有 MCP 工具权限，可把本任务交给任意模型，再把回答粘贴回网页的「人工回填」框提交。',
  ].join('\n');
}

function publicTurnForUi(turn) {
  if (!turn) return null;
  return {
    id: turn.id,
    kind: turn.kind,
    status: turn.status,
    outcome: turn.outcome || null,
    revision: turn.revision,
    routeId: turn.routeId,
    routeLabel: turn.routeLabel,
    model: turn.model,
    lessonId: turn.lessonId || null,
    prompt: turn.prompt,
    result: turn.result || null,
    createdAt: turn.createdAt,
    submittedAt: turn.submittedAt || null,
  };
}

async function prepareTurnForRun(store, { kind, route, lessonId, prompt, idempotencyKey }) {
  const result = await store.withWriteTransaction(() =>
    store.prepareTurn({
      kind,
      lessonId,
      routeId: route.id,
      prompt,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    })
  );
  return result;
}

async function submitResult(store, { turn, result, status = 'completed' }) {
  const submitted = await store.withWriteTransaction(() =>
    store.submitTurn({
      turnId: turn.id,
      expectedRevision: turn.revision,
      idempotencyKey: `ai-submit:${turn.id}:${status}`,
      status,
      result,
    })
  );
  return submitted.turn;
}

async function recordFailure(store, turn, error) {
  try {
    await submitResult(store, {
      turn,
      status: 'failed',
      result: {
        text: '',
        error: clean(error?.message || error, 2000),
        routeId: turn.routeId,
      },
    });
  } catch {
    // A manual submit may have won the race; the run error is still reported.
  }
}

function publicUsage(result) {
  return {
    tokens: Number(result?.usage?.totalTokens || 0),
    seconds: Number(((result?.durationMs || 0) / 1000).toFixed(1)),
    costCny: 0,
  };
}

/**
 * One text answer (learning Q&A or interview answer) on an explicit API route.
 */
export function startTextRun({
  store,
  kind,
  routeId,
  lessonId,
  question,
  answer,
  track,
  idempotencyKey,
  timeoutMs,
}) {
  const route = apiRouteFor(routeId);
  const timeout = normalizeTimeout(timeoutMs);
  const prompt =
    kind === 'interview'
      ? buildInterviewPrompt({ route, store, lessonId, question, answer, track })
      : buildLearningPrompt({ route, store, lessonId, question });
  const requestFingerprint = fingerprint({
    kind,
    routeId: route.id,
    lessonId: clean(lessonId, 160) || store.state?.focus?.lessonId || null,
    question: clean(question, 4000),
    answer: clean(answer, 8000),
    track: track === 'fde' ? 'fde' : 'delivery',
    prompt,
  });
  const runKey = idempotencyKey ? `text:${kind}:${clean(idempotencyKey, 160)}` : null;
  const turnKey = idempotencyKey
    ? `turn:${kind}:${clean(idempotencyKey, 160)}`
    : null;

  const started = runtimeRuns.start({
    kind: `text-${kind}`,
    idempotencyKey: runKey,
    fingerprint: requestFingerprint,
    timeoutMs: timeout,
    execute: async ({ signal, run }) => {
      const prepared = await prepareTurnForRun(store, {
        kind,
        route,
        lessonId,
        prompt,
        idempotencyKey: turnKey || `turn:${run.id}`,
      });
      const turn = prepared.turn;
      run.turnId = turn.id;

      // A restart can lose the in-memory run while the persisted turn survives.
      if (turn.status === 'submitted' && turn.result) {
        return {
          answer: turn.result.text || '',
          turn: publicTurnForUi(turn),
          route: publicRoute(route),
          deduplicatedTurn: true,
        };
      }

      let generated;
      try {
        generated = await generateText(route.id, buildMessages(route, prompt), {
          signal,
          timeoutMs: timeout,
          maxOutputTokens: kind === 'interview' ? 1400 : 1100,
        });
      } catch (error) {
        await recordFailure(store, turn, error);
        throw error;
      }

      const submittedTurn = await submitResult(store, {
        turn,
        result: {
          text: generated.text,
          reviewer: route.label,
          routeId: route.id,
          usage: publicUsage(generated),
        },
      });

      return {
        answer: generated.text,
        turn: publicTurnForUi(submittedTurn),
        route: publicRoute(route),
        usage: generated.usage,
        finishReason: generated.finishReason,
        durationMs: generated.durationMs,
      };
    },
  });

  return {
    run: started.run,
    deduplicated: started.deduplicated,
    route: publicRoute(route),
  };
}

export function startLearningRun(options) {
  return startTextRun({ ...options, kind: 'tutor', answer: '', track: 'delivery' });
}

export function startInterviewTextRun(options) {
  return startTextRun({ ...options, kind: 'interview', track: options.track || 'delivery' });
}

/**
 * Prepare a host-route task that can be copied (with its turnId) into any host
 * or browser AI and submitted back manually. No network call is made.
 */
export async function prepareHostTurn({
  store,
  kind = 'tutor',
  routeId,
  lessonId,
  prompt,
  idempotencyKey,
  expectedRevision,
}) {
  const route = routeFor(routeId);
  if (route.kind !== 'host' && route.id !== 'host') {
    throw new RunError(
      'HOST_ROUTE_REQUIRED',
      `当前路由「${route.label}」不是 host；请使用真实模型运行，或先在顶栏切回宿主模型。`
    );
  }
  const prepared = await store.withWriteTransaction(() =>
    store.prepareTurn({
      kind,
      lessonId,
      routeId: route.id,
      prompt,
      idempotencyKey: idempotencyKey ? `host:${kind}:${clean(idempotencyKey, 160)}` : undefined,
      ...(expectedRevision === undefined || expectedRevision === null
        ? {}
        : { expectedRevision }),
    })
  );
  const turn = prepared.turn;
  return {
    turn: publicTurnForUi(turn),
    hostTask: buildHostTask(turn),
    deduplicated: prepared.deduplicated,
    route: publicRoute(route),
  };
}

export function prepareLearningHostTurn({
  store,
  routeId,
  lessonId,
  question,
  idempotencyKey,
  expectedRevision,
}) {
  const route = routeFor(routeId);
  if (route.kind !== 'host' && route.id !== 'host') {
    throw new RunError('HOST_ROUTE_REQUIRED', `路由「${route.label}」不是宿主路由。`);
  }
  const prompt = buildLearningPrompt({ route, store, lessonId, question });
  return prepareHostTurn({
    store,
    kind: 'tutor',
    routeId: route.id,
    lessonId,
    prompt,
    idempotencyKey,
    expectedRevision,
  });
}

export function prepareInterviewHostTurn({
  store,
  routeId,
  lessonId,
  question,
  answer,
  track,
  idempotencyKey,
  expectedRevision,
}) {
  const route = routeFor(routeId);
  if (route.kind !== 'host' && route.id !== 'host') {
    throw new RunError('HOST_ROUTE_REQUIRED', `路由「${route.label}」不是宿主路由。`);
  }
  const prompt = buildInterviewPrompt({
    route,
    store,
    lessonId,
    question,
    answer,
    track,
  });
  return prepareHostTurn({
    store,
    kind: 'interview',
    routeId: route.id,
    lessonId,
    prompt,
    idempotencyKey,
    expectedRevision,
  });
}

/**
 * Run exactly two independent reviewers plus one summarizer. Both reviewers
 * and the summarizer are explicit page-selected aliases; a failure is shown as
 * that reviewer's failure and is never replaced by another route.
 */
export function startCouncilRun({
  store,
  question,
  answer,
  lessonId,
  reviewRouteIds,
  summaryRouteId,
  idempotencyKey,
  timeoutMs,
}) {
  if (!Array.isArray(reviewRouteIds) || reviewRouteIds.length !== 2) {
    throw new RunError('COUNCIL_REVIEW_BUDGET', '真实会诊必须显式选择 2 个不同的评审路由。');
  }
  const reviews = reviewRouteIds.map((id) => apiRouteFor(id));
  if (new Set(reviews.map((route) => route.id)).size !== reviews.length) {
    throw new RunError('COUNCIL_REVIEW_DUPLICATE', '两个独立评审必须使用不同路由。');
  }
  const summary = apiRouteFor(summaryRouteId);
  const timeout = normalizeTimeout(timeoutMs);
  const context = lessonSnapshot(store, lessonId);
  const evidence = {
    question: clean(question, 4000),
    answer: clean(answer, 8000),
    lessonId: context.lessonId || null,
    courseTitle: context.courseTitle,
    lessonTitle: context.lessonTitle,
    courseSummary: context.summary,
    weakestConcept: context.weakest,
  };
  const requestFingerprint = fingerprint({
    question: evidence.question,
    answer: evidence.answer,
    lessonId: evidence.lessonId,
    reviews: reviews.map((route) => route.id),
    summary: summary.id,
  });
  const runKey = idempotencyKey
    ? `council:${clean(idempotencyKey, 160)}`
    : null;

  const started = runtimeRuns.start({
    kind: 'council-api',
    idempotencyKey: runKey,
    fingerprint: requestFingerprint,
    // Two sequential phases (parallel reviews then one summary), each capped by
    // the same per-request timeout. Add headroom for preflight/JSON handling.
    timeoutMs: Math.min(240_000, timeout * 2 + 5_000),
    execute: async ({ signal }) => {
      const result = await runCouncil(
        reviews.map((route) => route.id),
        summary.id,
        evidence,
        { signal, timeoutMs: timeout, maxOutputTokens: 1200 }
      );
      return result;
    },
  });

  return {
    run: started.run,
    deduplicated: started.deduplicated,
    routes: {
      reviews: reviews.map(publicRoute),
      summary: publicRoute(summary),
    },
  };
}

export function pollRun(runId) {
  return { run: runtimeRuns.get(runId) };
}

export function cancelRun(runId) {
  return runtimeRuns.cancel(runId);
}
