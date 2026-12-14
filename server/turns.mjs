/**
 * Study Studio — Persistent, idempotent host-turn handoff and four-wolf council.
 *
 * Design:
 * - prepareTurn() persists a complete packet (route + prompt + context) before
 *   the host calls any model. The packet survives process restarts.
 * - submitTurn() commits the host/model result exactly once. Repeating the same
 *   submission with the same idempotency key returns the stored result; a
 *   conflicting payload is rejected instead of silently overwriting.
 * - The four-wolf council ("四狼教子") uses the same turn ledger: four independent
 *   role turns are prepared, submitted one by one, then synthesized locally
 *   without any network call.
 */

import crypto from 'node:crypto';
import { getWeakestConcept } from './engine.mjs';
import { selectModelRoute } from './model-routes.mjs';

export const TURN_STATE_VERSION = 3;
export const WOLF_ROLES = [
  {
    id: 'cause',
    name: '断因狼',
    icon: '🐺',
    focus: '因果链与前提',
    instruction:
      '只审因果链：区分相关与因果，检查前提是否成立、结论是否越界。指出最多 2 个断点。',
  },
  {
    id: 'counter',
    name: '反例狼',
    icon: '🐺',
    focus: '反例与边界',
    instruction:
      '只找反例与边界条件：给一个最小反例，说明答案在哪种场景会失效。',
  },
  {
    id: 'field',
    name: '落地狼',
    icon: '🐺',
    focus: '步骤与成本',
    instruction:
      '只审可执行性：给出 3 步以内的落地动作，说明时间/成本/失败兜底。',
  },
  {
    id: 'judge',
    name: '验收狼',
    icon: '🐺',
    focus: '验收与下一题',
    instruction:
      '只审验收：给出 0–10 分、一条可测通过条件，以及下一道最小检验题。',
  },
];

const TURN_KINDS = new Set(['tutor', 'council', 'interview', 'ptt', 'custom']);

export class StudyTurnError extends Error {
  constructor(message, code = 'STUDY_TURN_ERROR') {
    super(message);
    this.name = 'StudyTurnError';
    this.code = code;
  }
}

function nowIso(now) {
  return (now instanceof Date ? now : new Date(now || Date.now())).toISOString();
}

function cleanText(value, max = 8000) {
  return String(value == null ? '' : value)
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, max);
}

function cleanKey(value) {
  const key = cleanText(value, 160);
  return key || '';
}

function normalizeKind(value) {
  return TURN_KINDS.has(value) ? value : 'tutor';
}

function normalizeStringList(value, maxItems = 8, maxLength = 400) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? cleanText(item, maxLength) : ''))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeScore(value) {
  if (value === undefined || value === null || value === '') return null;
  const score = Number(value);
  if (!Number.isFinite(score)) return null;
  return Math.max(0, Math.min(10, Number(score.toFixed(2))));
}

function parseRevision(value) {
  if (value === undefined || value === null || value === '') return null;
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 0) {
    throw new StudyTurnError('revision 必须是非负整数', 'TURN_REVISION_INVALID');
  }
  return revision;
}

function sanitizeContext(value, depth = 0) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return cleanText(value, 4000);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= 4) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 24).map((item) => sanitizeContext(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).slice(0, 48)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      out[key] = sanitizeContext(value[key], depth + 1);
    }
    return out;
  }
  return null;
}

function canonicalize(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    .join(',')}}`;
}

export function fingerprint(value) {
  return crypto.createHash('sha256').update(canonicalize(value)).digest('hex').slice(0, 32);
}

function makeId(prefix) {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function findLessonRecord(state, lessonId) {
  if (!lessonId) return null;
  for (const course of state.courses || []) {
    for (const section of course.sections || []) {
      for (const lesson of section.lessons || []) {
        if (lesson.id === lessonId) return { course, section, lesson };
      }
    }
  }
  return null;
}

function collectLessonContext(state, lessonId) {
  const targetId = lessonId || state.focus?.lessonId || null;
  const found = findLessonRecord(state, targetId);
  if (!found) {
    return {
      lessonId: targetId || null,
      lessonTitle: '',
      courseId: state.focus?.courseId || null,
      courseTitle: '',
      mastery: null,
      status: '',
      weakestConcept: null,
      summary: '',
      bodyExcerpt: '',
      mode: state.mode || 'guide',
      memoryGlobal: cleanText(state.memoryGlobal || '', 800),
    };
  }
  const weakest = getWeakestConcept(found.lesson);
  return {
    lessonId: found.lesson.id,
    lessonTitle: found.lesson.title,
    courseId: found.course.id,
    courseTitle: found.course.title,
    sectionTitle: found.section.title,
    mastery: found.lesson.mastery == null ? null : Number(found.lesson.mastery.toFixed(3)),
    status: found.lesson.status || 'available',
    weakestConcept: weakest
      ? { title: weakest.title, mastery: Number(weakest.mastery.toFixed(3)), index: weakest.index }
      : null,
    summary: cleanText(found.lesson.summary || '', 1200),
    bodyExcerpt: cleanText(found.lesson.body || '', 1600),
    mode: state.mode || 'guide',
    memoryGlobal: cleanText(state.memoryGlobal || '', 800),
  };
}

function lessonContextLines(context) {
  if (!context?.lessonId) return ['课程上下文：暂无聚焦课时。'];
  const lines = [
    `课程：${context.courseTitle || '未命名课程'} / ${context.lessonTitle || context.lessonId}`,
    `课时状态：${context.status || 'available'}${
      context.mastery == null ? '｜掌握度：未开始' : `｜掌握度：${Math.round(context.mastery * 100)}%`
    }`,
  ];
  if (context.weakestConcept) {
    lines.push(
      `最弱概念：${context.weakestConcept.title}（${Math.round(
        context.weakestConcept.mastery * 100
      )}%）`
    );
  }
  if (context.summary) lines.push(`课时总结：${context.summary}`);
  if (context.bodyExcerpt) lines.push(`课时正文摘录：${context.bodyExcerpt}`);
  if (context.memoryGlobal) lines.push(`学习者长期记忆：${context.memoryGlobal}`);
  return lines;
}

function buildTutorPrompt({ turnId, idempotencyKey, route, context, explicitPrompt }) {
  const task = explicitPrompt || '按 Study Studio 四段式教法带学这一课：先测 → 最小例子 → 变体检验 → 卡点记录。';
  return [
    `【Study Studio 宿主回合 · ${route.label}】`,
    ...lessonContextLines(context),
    '',
    `任务：${task}`,
    '',
    '授课要求：结论先行；一次只讲一个点；讲完立刻出 1 道可验证的检验题；不要编造课程正文没有的事实。',
    `回传要求：完成后调用 study_submit_turn，turnId="${turnId}"，idempotencyKey="${idempotencyKey}"，result 至少包含 text 与本回合的 verdict/score（如有）。`,
  ].join('\n');
}

function buildWolfPrompt({ role, route, councilId, turnId, question, answer, context }) {
  return [
    `【四狼教子 · ${role.name} · ${route.label}】`,
    `会诊编号：${councilId}`,
    `你的唯一职责：${role.focus}。${role.instruction}`,
    '不要假设其他狼的结论，也不要重复它们的角度。',
    '',
    ...lessonContextLines(context),
    '',
    `学习者的问题：${question}`,
    `学习者的作答：${answer || '（尚未作答）'}`,
    '',
    '请独立审阅，并只返回一个 JSON 对象（不要 Markdown 代码围栏）：',
    '{"verdict":"一句话结论","strengths":["最多2条"],"gaps":["最多2条"],"nextStep":"一个最小动作","score":0}',
    'score 为 0–10 的整数。',
    `完成后调用 study_submit_turn，turnId="${turnId}"，result.text 放你的 JSON 或纯文本审阅，result.score 填分数。`,
  ].join('\n');
}

function normalizeTurnStateRecord(turn) {
  if (!turn || typeof turn !== 'object') return null;
  const status = ['prepared', 'submitted'].includes(turn.status)
    ? turn.status
    : turn.submittedAt
    ? 'submitted'
    : 'prepared';
  const revision =
    Number.isInteger(turn.revision) && turn.revision >= 0
      ? turn.revision
      : status === 'submitted'
      ? 1
      : 0;
  return {
    ...turn,
    status,
    revision,
    outcome: status === 'submitted' ? turn.outcome || 'completed' : null,
    prepareKey: cleanKey(turn.prepareKey) || null,
    prepareFingerprint: turn.prepareFingerprint || null,
    submitKey: cleanKey(turn.submitKey) || null,
    submitFingerprint: turn.submitFingerprint || null,
    prompt: cleanText(turn.prompt, 20000),
    result: turn.result && typeof turn.result === 'object' ? turn.result : null,
  };
}

/**
 * Add/normalize persistent turn, council and routing state. Safe to call on
 * legacy v2 state files; does not remove any existing data.
 */
export function normalizeTurnState(state) {
  if (!state || typeof state !== 'object') return state;
  state.version = Math.max(Number(state.version) || 0, TURN_STATE_VERSION);

  if (!state.turns || typeof state.turns !== 'object' || Array.isArray(state.turns)) {
    state.turns = {};
  }
  for (const [id, turn] of Object.entries(state.turns)) {
    const normalized = normalizeTurnStateRecord({ ...turn, id: turn?.id || id });
    if (normalized) state.turns[id] = normalized;
    else delete state.turns[id];
  }
  const turnOrder = Array.isArray(state.turnOrder) ? state.turnOrder : Object.keys(state.turns);
  state.turnOrder = [...new Set(turnOrder.filter((id) => state.turns[id]))];
  for (const id of Object.keys(state.turns)) {
    if (!state.turnOrder.includes(id)) state.turnOrder.push(id);
  }

  if (!state.councils || typeof state.councils !== 'object' || Array.isArray(state.councils)) {
    state.councils = {};
  }
  for (const [id, council] of Object.entries(state.councils)) {
    if (!council || typeof council !== 'object') {
      delete state.councils[id];
      continue;
    }
    if (!Array.isArray(council.roles)) council.roles = [];
    council.revision =
      Number.isInteger(council.revision) && council.revision >= 0 ? council.revision : 0;
  }
  const councilOrder = Array.isArray(state.councilOrder)
    ? state.councilOrder
    : Object.keys(state.councils);
  state.councilOrder = [...new Set(councilOrder.filter((id) => state.councils[id]))];
  for (const id of Object.keys(state.councils)) {
    if (!state.councilOrder.includes(id)) state.councilOrder.push(id);
  }

  if (!state.modelRouting || typeof state.modelRouting !== 'object') {
    state.modelRouting = { selectedRouteId: 'host', updatedAt: null };
  }
  if (!cleanKey(state.modelRouting.selectedRouteId)) state.modelRouting.selectedRouteId = 'host';
  return state;
}

function findTurnByPrepareKey(state, key) {
  if (!key) return null;
  return Object.values(state.turns).find((turn) => turn.prepareKey === key) || null;
}

function findTurnBySubmitKey(state, key) {
  if (!key) return null;
  return Object.values(state.turns).find((turn) => turn.submitKey === key) || null;
}

function insertTurn(state, turn) {
  state.turns[turn.id] = turn;
  state.turnOrder.push(turn.id);
  return turn;
}

function publicTurn(turn) {
  if (!turn) return null;
  return {
    id: turn.id,
    kind: turn.kind,
    status: turn.status,
    revision: turn.revision ?? 0,
    outcome: turn.outcome || null,
    routeId: turn.routeId,
    routeLabel: turn.routeLabel,
    model: turn.model,
    lessonId: turn.lessonId || null,
    councilId: turn.councilId || null,
    roleId: turn.roleId || null,
    prompt: turn.prompt,
    systemHint: turn.systemHint || '',
    context: turn.context || null,
    result: turn.result || null,
    createdAt: turn.createdAt,
    updatedAt: turn.updatedAt,
    submittedAt: turn.submittedAt || null,
  };
}

/**
 * Prepare one persistent host turn. Throws on unknown/unavailable route or
 * idempotency-key conflict.
 */
export function prepareTurnInState(state, input = {}, routes = [], now = new Date()) {
  normalizeTurnState(state);
  const expectedRevision = parseRevision(input.expectedRevision);
  const kind = normalizeKind(input.kind);
  const selectedRouteId = state.modelRouting?.selectedRouteId || 'host';
  const requestedRouteId = cleanText(input.routeId || selectedRouteId, 32) || 'host';
  const lessonId = cleanText(input.lessonId, 160) || state.focus?.lessonId || null;
  const explicitPrompt = cleanText(input.prompt, 20000);
  const context = sanitizeContext(input.context);
  const prepareKey = cleanKey(input.idempotencyKey) || `prep:${crypto.randomUUID()}`;
  const requestShape = {
    kind,
    lessonId,
    prompt: explicitPrompt,
    routeId: requestedRouteId,
    context,
    councilId: cleanText(input.councilId, 160) || null,
    roleId: cleanText(input.roleId, 40) || null,
  };
  const requestFingerprint = fingerprint(requestShape);

  const existing = findTurnByPrepareKey(state, prepareKey);
  if (existing) {
    if (expectedRevision != null && expectedRevision !== (existing.revision ?? 0)) {
      throw new StudyTurnError(
        `回合 ${existing.id} 的当前 revision 为 ${existing.revision ?? 0}，与请求的 ${expectedRevision} 不一致；请刷新后重试`,
        'TURN_REVISION_CONFLICT'
      );
    }
    if (existing.prepareFingerprint && existing.prepareFingerprint !== requestFingerprint) {
      throw new StudyTurnError(
        `幂等键「${prepareKey}」已用于不同的准备请求，拒绝覆盖已有回合`,
        'TURN_IDEMPOTENCY_CONFLICT'
      );
    }
    return { turn: publicTurn(existing), deduplicated: true, routes };
  }
  if (expectedRevision != null && expectedRevision !== 0) {
    throw new StudyTurnError(
      `新回合只能从 revision 0 开始，收到 ${expectedRevision}`,
      'TURN_REVISION_CONFLICT'
    );
  }

  const route = selectModelRoute(
    { routeId: requestedRouteId, selectedRouteId },
    routes
  );
  const lessonContext = collectLessonContext(state, lessonId);
  const turnId = makeId('turn');
  const submitKey = `submit:${turnId}`;
  const prompt =
    explicitPrompt ||
    (kind === 'tutor'
      ? buildTutorPrompt({
          turnId,
          idempotencyKey: submitKey,
          route,
          context: lessonContext,
          explicitPrompt: '',
        })
      : '');
  if (!prompt) {
    throw new StudyTurnError('准备非教学回合时必须提供 prompt', 'TURN_PROMPT_REQUIRED');
  }

  const createdAt = nowIso(now);
  const turn = {
    id: turnId,
    kind,
    status: 'prepared',
    revision: 0,
    outcome: null,
    routeId: route.id,
    routeLabel: route.label,
    model: route.model || null,
    systemHint: route.systemHint || '',
    lessonId: lessonContext.lessonId || lessonId || null,
    councilId: requestShape.councilId,
    roleId: requestShape.roleId,
    prompt,
    context: {
      lesson: lessonContext,
      provided: context,
    },
    prepareKey,
    prepareFingerprint: requestFingerprint,
    submitKey: null,
    submitFingerprint: null,
    result: null,
    createdAt,
    updatedAt: createdAt,
    submittedAt: null,
  };
  insertTurn(state, turn);
  return { turn: publicTurn(turn), deduplicated: false, routes };
}

function parseJsonReview(text) {
  const raw = cleanText(text, 12000);
  if (!raw) return {};
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeResult(raw = {}, outcome = 'completed') {
  const source = raw && typeof raw === 'object' ? raw : {};
  const text = cleanText(source.text || source.response || '', 12000);
  const parsed = parseJsonReview(text);
  const usage = source.usage && typeof source.usage === 'object' ? source.usage : {};
  return {
    outcome,
    text,
    verdict: cleanText(source.verdict || parsed.verdict || '', 1000),
    strengths: normalizeStringList(source.strengths || parsed.strengths),
    gaps: normalizeStringList(source.gaps || parsed.gaps),
    nextStep: cleanText(source.nextStep || parsed.nextStep || '', 1000),
    score: normalizeScore(source.score ?? parsed.score),
    reviewer: cleanText(source.reviewer || '', 120),
    routeId: cleanText(source.routeId || '', 40) || null,
    usage: {
      tokens: Number.isFinite(Number(usage.tokens)) ? Number(usage.tokens) : 0,
      costCny: Number.isFinite(Number(usage.costCny)) ? Number(usage.costCny) : 0,
      seconds: Number.isFinite(Number(usage.seconds)) ? Number(usage.seconds) : 0,
    },
    error: cleanText(source.error || '', 2000) || null,
  };
}

function uniqueStrings(items, limit = 8) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const value = cleanText(item, 400);
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

function synthesizeCouncil(council, now) {
  const reviewed = council.roles.filter((role) => role.status === 'completed');
  const failed = council.roles.filter((role) => role.status === 'failed');
  const scores = reviewed
    .map((role) => role.score)
    .filter((score) => typeof score === 'number' && Number.isFinite(score));
  const avgScore = scores.length
    ? Number((scores.reduce((sum, score) => sum + score, 0) / scores.length).toFixed(2))
    : null;

  const allStrengths = council.roles.flatMap((role) => role.strengths || []);
  const allGaps = council.roles.flatMap((role) => role.gaps || []);
  const strengthCounts = new Map();
  for (const item of allStrengths) {
    const key = item.toLowerCase();
    strengthCounts.set(key, (strengthCounts.get(key) || 0) + 1);
  }
  const consensus = uniqueStrings(
    allStrengths.filter((item) => (strengthCounts.get(item.toLowerCase()) || 0) >= 2),
    4
  );
  const disagreements = [];
  if (scores.length >= 2) {
    const spread = Math.max(...scores) - Math.min(...scores);
    if (spread >= 2) {
      disagreements.push(`评分分歧 ${spread} 分（${Math.min(...scores)}–${Math.max(...scores)}），建议按最低分项补练`);
    }
  }
  if (failed.length) {
    disagreements.push(`${failed.length} 只狼未交卷：${failed.map((role) => role.name).join('、')}`);
  }

  let verdict;
  if (reviewed.length < council.roles.length) {
    verdict = `会诊完成（${reviewed.length}/${council.roles.length}），有狼未交卷`;
  } else if (avgScore == null) {
    verdict = '会诊完成：按各狼意见补最弱一处，再复测';
  } else if (avgScore >= 8) {
    verdict = '通过：可以进入下一题或申请毕业';
  } else if (avgScore >= 6) {
    verdict = '基本过关：补一处最弱因果，再复测';
  } else {
    verdict = '未过关：先重讲核心概念，再做最小练习';
  }

  const nextStep =
    uniqueStrings(council.roles.map((role) => role.nextStep).filter(Boolean), 4)[0] ||
    '按最弱一项补一个最小练习，再回来复测。';

  council.synthesis = {
    verdict,
    avgScore,
    reviewed: reviewed.length,
    total: council.roles.length,
    consensus: consensus.length ? consensus : uniqueStrings(allStrengths, 3),
    gaps: uniqueStrings(allGaps, 6),
    disagreements,
    nextStep,
    reviews: council.roles.map((role) => ({
      roleId: role.roleId,
      name: role.name,
      status: role.status,
      routeLabel: role.routeLabel,
      score: role.score,
      verdict: role.verdict,
    })),
    generatedAt: nowIso(now),
  };
  council.status = 'complete';
  council.completedAt = nowIso(now);
}

function updateCouncilForTurn(state, turn, now) {
  const council = turn.councilId ? state.councils[turn.councilId] : null;
  if (!council) return null;
  const role = council.roles.find(
    (item) => item.roleId === turn.roleId || item.turnId === turn.id
  );
  if (role) {
    role.status = turn.outcome || 'completed';
    role.score = turn.result?.score ?? null;
    role.verdict = turn.result?.verdict || '';
    role.strengths = turn.result?.strengths || [];
    role.gaps = turn.result?.gaps || [];
    role.nextStep = turn.result?.nextStep || '';
    role.submittedAt = turn.submittedAt;
  }
  council.updatedAt = nowIso(now);
  council.revision = (council.revision ?? 0) + 1;
  const allTerminal = council.roles.every((item) =>
    ['completed', 'failed'].includes(item.status)
  );
  if (allTerminal) synthesizeCouncil(council, now);
  else council.status = 'reviewing';
  return council;
}

/**
 * Commit one host/model result. Replays with the same payload are idempotent;
 * conflicting replays throw instead of overwriting the first committed result.
 */
export function submitTurnInState(state, input = {}, now = new Date()) {
  normalizeTurnState(state);
  const turnId = cleanText(input.turnId, 160);
  if (!turnId) throw new StudyTurnError('submitTurn 需要 turnId', 'TURN_ID_REQUIRED');
  const turn = state.turns[turnId];
  if (!turn) throw new StudyTurnError(`未找到回合：${turnId}`, 'TURN_NOT_FOUND');

  const expectedRevision = parseRevision(input.expectedRevision);
  const outcome = input.status === 'failed' ? 'failed' : 'completed';
  const result = normalizeResult(input.result, outcome);
  const submitFingerprint = fingerprint({ outcome, result });
  const submitKey = cleanKey(input.idempotencyKey) || `submit:${turnId}`;

  if (turn.status === 'submitted') {
    const sameSubmission =
      turn.submitFingerprint && turn.submitFingerprint === submitFingerprint;
    if (sameSubmission) {
      return {
        turn: publicTurn(turn),
        deduplicated: true,
        council: turn.councilId ? buildCouncilPayload(state, state.councils[turn.councilId]) : null,
      };
    }
    if (expectedRevision != null && expectedRevision !== (turn.revision ?? 0)) {
      throw new StudyTurnError(
        `回合 ${turn.id} 已提交且当前 revision 为 ${turn.revision ?? 0}，与请求的 ${expectedRevision} 不一致；请刷新后重试`,
        'TURN_REVISION_CONFLICT'
      );
    }
    throw new StudyTurnError(
      '该回合已提交，且本次内容与首次提交不同；如需重做请准备新回合',
      'TURN_ALREADY_SUBMITTED'
    );
  }

  if (expectedRevision != null && expectedRevision !== (turn.revision ?? 0)) {
    throw new StudyTurnError(
      `回合 ${turn.id} 当前 revision 为 ${turn.revision ?? 0}，与请求的 ${expectedRevision} 不一致；请刷新后重试`,
      'TURN_REVISION_CONFLICT'
    );
  }

  const keyOwner = findTurnBySubmitKey(state, submitKey);
  if (keyOwner && keyOwner.id !== turn.id) {
    throw new StudyTurnError(
      `幂等键「${submitKey}」已用于回合 ${keyOwner.id}`,
      'TURN_IDEMPOTENCY_CONFLICT'
    );
  }

  const submittedAt = nowIso(now);
  turn.status = 'submitted';
  turn.revision = (turn.revision ?? 0) + 1;
  turn.outcome = outcome;
  turn.result = result;
  turn.submitKey = submitKey;
  turn.submitFingerprint = submitFingerprint;
  turn.submittedAt = submittedAt;
  turn.updatedAt = submittedAt;

  const council = updateCouncilForTurn(state, turn, now);
  return {
    turn: publicTurn(turn),
    deduplicated: false,
    council: council ? buildCouncilPayload(state, council) : null,
  };
}

function chooseCouncilRoutes(routes, selectedRouteId, explicitRouteIds) {
  const available = routes.filter((route) => route.available);
  if (!available.length) {
    throw new StudyTurnError('没有可用的模型路由', 'MODEL_ROUTE_UNAVAILABLE');
  }
  if (Array.isArray(explicitRouteIds) && explicitRouteIds.length) {
    const picked = explicitRouteIds.map((id) => {
      const route = routes.find((item) => item.id === id);
      if (!route) throw new StudyTurnError(`未知模型路由：${id}`, 'MODEL_ROUTE_UNKNOWN');
      if (!route.available) {
        throw new StudyTurnError(
          `模型路由「${route.label}」未配置凭据${route.unavailableReason ? `（${route.unavailableReason}）` : ''}`,
          'MODEL_ROUTE_UNAVAILABLE'
        );
      }
      return route;
    });
    return picked.slice(0, 4);
  }

  const selected = routes.find((route) => route.id === (selectedRouteId || 'host'));
  if (!selected) {
    throw new StudyTurnError(`未知模型路由：${selectedRouteId}`, 'MODEL_ROUTE_UNKNOWN');
  }
  if (!selected.available) {
    throw new StudyTurnError(
      `当前顶栏路由「${selected.label}」未配置凭据${selected.unavailableReason ? `（${selected.unavailableReason}）` : ''}`,
      'MODEL_ROUTE_UNAVAILABLE'
    );
  }
  const pool = [selected];
  for (const route of available) {
    if (pool.length >= 4) break;
    if (!pool.some((item) => item.id === route.id)) pool.push(route);
  }
  return pool;
}

/**
 * Prepare one council session with four independent role turns. When only one
 * route is available the four wolves share it (single-model multi-perspective);
 * when multiple routes are configured the roles are distributed across them.
 */
export function prepareCouncilInState(state, input = {}, routes = [], now = new Date()) {
  normalizeTurnState(state);
  const question = cleanText(input.question, 4000);
  if (!question) {
    throw new StudyTurnError('四狼会诊需要 question', 'COUNCIL_QUESTION_REQUIRED');
  }
  const answer = cleanText(input.answer, 8000);
  const lessonId = cleanText(input.lessonId, 160) || state.focus?.lessonId || null;
  const explicitRouteIds = Array.isArray(input.routeIds)
    ? input.routeIds.map((id) => cleanText(id, 32)).filter(Boolean).slice(0, 4)
    : [];
  const requestKey =
    cleanKey(input.idempotencyKey) || cleanKey(input.requestId) || `council-req:${crypto.randomUUID()}`;
  const requestShape = { question, answer, lessonId, routeIds: explicitRouteIds };
  const requestFingerprint = fingerprint(requestShape);

  const existing = state.councilOrder
    .map((id) => state.councils[id])
    .find((council) => council?.requestKey === requestKey);
  if (existing) {
    if (existing.requestFingerprint && existing.requestFingerprint !== requestFingerprint) {
      throw new StudyTurnError(
        `幂等键「${requestKey}」已用于不同的会诊请求，拒绝覆盖`,
        'COUNCIL_IDEMPOTENCY_CONFLICT'
      );
    }
    return { council: buildCouncilPayload(state, existing), deduplicated: true, routes };
  }

  const pool = chooseCouncilRoutes(
    routes,
    state.modelRouting?.selectedRouteId || 'host',
    explicitRouteIds
  );
  const councilId = makeId('council');
  const createdAt = nowIso(now);
  const lessonContext = collectLessonContext(state, lessonId);
  const council = {
    id: councilId,
    status: 'reviewing',
    revision: 0,
    question,
    answer,
    lessonId: lessonContext.lessonId || lessonId || null,
    requestKey,
    requestFingerprint,
    roles: [],
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    synthesis: null,
  };

  WOLF_ROLES.forEach((role, index) => {
    const route = pool[index % pool.length];
    const turnId = makeId('turn');
    const prompt = buildWolfPrompt({
      role,
      route,
      councilId,
      turnId,
      question,
      answer,
      context: lessonContext,
    });
    const turn = {
      id: turnId,
      kind: 'council',
      status: 'prepared',
      outcome: null,
      routeId: route.id,
      routeLabel: route.label,
      model: route.model || null,
      systemHint: route.systemHint || '',
      lessonId: lessonContext.lessonId || lessonId || null,
      councilId,
      roleId: role.id,
      prompt,
      context: {
        lesson: lessonContext,
        council: { id: councilId, question, answer, roleId: role.id },
      },
      prepareKey: `council:${councilId}:${role.id}`,
      prepareFingerprint: fingerprint({
        councilId,
        roleId: role.id,
        question,
        answer,
        routeId: route.id,
      }),
      submitKey: null,
      submitFingerprint: null,
      result: null,
      createdAt,
      updatedAt: createdAt,
      submittedAt: null,
    };
    insertTurn(state, turn);
    council.roles.push({
      roleId: role.id,
      name: role.name,
      icon: role.icon,
      focus: role.focus,
      turnId,
      routeId: route.id,
      routeLabel: route.label,
      model: route.model || null,
      status: 'prepared',
      score: null,
      verdict: '',
      strengths: [],
      gaps: [],
      nextStep: '',
      submittedAt: null,
    });
  });

  state.councils[councilId] = council;
  state.councilOrder.push(councilId);
  return { council: buildCouncilPayload(state, council), deduplicated: false, routes };
}

export function latestCouncil(state) {
  normalizeTurnState(state);
  for (let index = state.councilOrder.length - 1; index >= 0; index -= 1) {
    const council = state.councils[state.councilOrder[index]];
    if (council) return council;
  }
  return null;
}

export function getCouncil(state, councilId) {
  normalizeTurnState(state);
  if (councilId) return state.councils[councilId] || null;
  return latestCouncil(state);
}

export function buildCouncilPayload(state, council) {
  if (!council) return null;
  const turns = council.roles
    .map((role) => publicTurn(state.turns[role.turnId]))
    .filter(Boolean);
  return {
    id: council.id,
    status: council.status,
    revision: council.revision ?? 0,
    question: council.question,
    answer: council.answer,
    lessonId: council.lessonId,
    routeSummary: uniqueStrings(
      council.roles.map((role) => `${role.routeLabel}${role.model ? ` · ${role.model}` : ''}`),
      8
    ),
    roles: council.roles.map((role) => ({ ...role })),
    turns,
    synthesis: council.synthesis || null,
    createdAt: council.createdAt,
    updatedAt: council.updatedAt,
    completedAt: council.completedAt || null,
  };
}

export function buildCouncilSummary(state, council = latestCouncil(state)) {
  if (!council) return null;
  return {
    id: council.id,
    status: council.status,
    question: cleanText(council.question, 300),
    lessonId: council.lessonId,
    roles: council.roles.map((role) => ({
      roleId: role.roleId,
      name: role.name,
      icon: role.icon,
      status: role.status,
      routeLabel: role.routeLabel,
      score: role.score,
    })),
    synthesis: council.synthesis
      ? {
          verdict: council.synthesis.verdict,
          avgScore: council.synthesis.avgScore,
          reviewed: council.synthesis.reviewed,
          total: council.synthesis.total,
        }
      : null,
    createdAt: council.createdAt,
    completedAt: council.completedAt || null,
  };
}
