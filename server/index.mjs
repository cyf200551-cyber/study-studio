#!/usr/bin/env node
/**
 * Antigravity Study Studio — MCP Server
 *
 * Exposes:
 * - UI Resource: ui://study-studio/app.html (MCP App, text/html;profile=mcp-app)
 * - Entrypoint Tool: study_open_studio (aux_pane + global sidebar entrypoints)
 * - Model+App Tutor Tools: BKT mastery, FSRS-5 spaced repetition, KC definitions,
 *   Feynman mastery proposals, Cornell notes, blackboard artifacts, friction/memory,
 *   course import (folder/markdown), and 10-week ledger updates.
 * - App-only Tools (visibility: ["app"]): lightweight state/lesson fetching,
 *   zero-token focus switching, DSH non-destructive sync, note/course management.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  BKT_DEFAULTS,
  MASTER_THRESHOLD,
  PROPOSAL_THRESHOLD,
  UNLOCK_THRESHOLD,
  updateBktMastery,
  computeLessonMastery,
  getWeakestConcept,
  resolveConceptIndex,
  normalizeReviewCard,
  scheduleFsrs,
  awardXp,
  computeLevel,
  recomputeCourseStatuses,
  getCourseProgress,
  collectDueReviews,
} from './engine.mjs';
import { StudyStore, findLessonInState } from './store.mjs';
import { resolveModelRoutes } from './model-routes.mjs';
import { computeCapabilities, capabilityError } from './capabilities.mjs';
import { loadOptionalFeature } from './optional-features.mjs';
import { loadSharedHub } from './shared-hub.mjs';
import { WOLF_ROLES } from './turns.mjs';
import {
  cancelRun,
  pollRun,
  prepareInterviewHostTurn,
  prepareLearningHostTurn,
  startCouncilRun,
  startInterviewTextRun,
  startLearningRun,
} from './ai-actions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://study-studio/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

// Parse CLI args (--data_dir=..., --web-only, --port=...)
const args = process.argv.slice(2);
let dataDir;
let webOnly = false;
let portArg = process.env.STUDY_WEB_PORT || '18923';
for (const a of args) {
  if (a.startsWith('--data_dir=')) dataDir = a.slice('--data_dir='.length);
  else if (a === '--web-only') webOnly = true;
  else if (a.startsWith('--port=')) portArg = a.slice('--port='.length);
}
const webPort = Number(portArg);
if (!/^\d+$/.test(portArg) || webPort > 65535) throw new Error('端口必须为 0 到 65535 的整数');
if (webOnly && process.env.STUDY_DISABLE_WEB === '1') throw new Error('--web-only 与 STUDY_DISABLE_WEB=1 冲突');

const store = new StudyStore({ dataDir: dataDir || undefined });
const CAPABILITIES = computeCapabilities();

function gate(capabilityName, actionLabel) {
  return capabilityError(CAPABILITIES, capabilityName, actionLabel);
}

// Neutral payloads used while the optional voice package is disabled or not
// installed. They never import the implementation, open a device or poll.
const IDLE_VOICE_STATUS = Object.freeze({
  recording: false,
  autoStopped: false,
  startedAt: null,
  speaking: false,
  hasLastRecording: false,
  lastDurationSec: null,
  maxRecordSec: 360,
});

const IDLE_INTERVIEW_CALL = Object.freeze({
  active: false,
  phase: 'idle',
  muted: false,
  micLevel: 0,
  elapsedSec: 0,
  turns: [],
  currentAiText: '',
  error: '',
});

async function getOptionalTelemetrySnapshot() {
  if (!CAPABILITIES.telemetry.enabled) return null;
  try {
    const telemetry = await loadOptionalFeature('telemetry');
    return telemetry.getCachedTelemetry();
  } catch {
    return null;
  }
}

function optionalFailure(actionLabel, err) {
  return {
    isError: true,
    content: [{ type: 'text', text: `${actionLabel}不可用：${err?.message || err}` }],
  };
}

function buildRuntimePayload() {
  return {
    modelRouting: store.getModelRouting(),
    capabilities: computeCapabilities(),
    council: store.getCouncilPayload(),
  };
}

function getAppHtmlPath() {
  return process.env.STUDY_STUDIO_APP_HTML || path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');
}

/**
 * Build compact course catalog (WITHOUT full lesson bodies) so payloads stay small (<100KB).
 */
function buildCatalogPayload(state) {
  const courses = (state.courses || []).map((c) => {
    const progress = getCourseProgress(c);
    return {
      id: c.id,
      title: c.title,
      source: c.source,
      sourceRef: c.sourceRef,
      progress,
      sections: (c.sections || []).map((sec) => {
        let secDone = 0;
        let secTotal = 0;
        const lessons = (sec.lessons || []).map((l) => {
          const isExam = l.kind === 'exam' || (l.title || '').includes('章节测验');
          if (!isExam) {
            secTotal += 1;
            if (l.status === 'mastered') secDone += 1;
          }
          const weakest = getWeakestConcept(l);
          const isDue = l.dueAt ? new Date(l.dueAt).getTime() <= Date.now() : false;
          return {
            id: l.id,
            title: l.title,
            kind: isExam ? 'exam' : 'study',
            status: l.status || 'locked',
            mastery: l.mastery == null ? null : Number(l.mastery.toFixed(3)),
            attempts: l.attempts || 0,
            correctCount: l.correctCount || 0,
            conceptCount: (l.concepts || []).length,
            weakConcept: weakest && weakest.mastery < 0.7 ? weakest.title : null,
            hasFriction: (l.friction || []).length > 0,
            noteCount: (l.notes || []).length,
            artifactCount: (state.artifacts?.[l.id] || []).length,
            isDue,
            dueAt: l.dueAt || null,
            hasProposal: Boolean(state.proposals?.[l.id] && state.proposals[l.id].status === 'pending'),
            threadCount: Array.isArray(state.lessonThreads?.[l.id])
              ? state.lessonThreads[l.id].filter((t) => t && t.conversationId).length
              : 0,
          };
        });
        return {
          title: sec.title,
          done: secDone,
          total: secTotal,
          lessons,
        };
      }),
    };
  });

  const dueReviews = collectDueReviews(state);
  const dueCount = dueReviews.filter((r) => r.isDue).length;
  const xp = state.xp || { total: 0, todayXp: 0 };
  const levelInfo = computeLevel(xp.total || 0);
  const routing = store.getModelRouting();
  const routes = routing.routes;
  const selectedRouteId = state.modelRouting?.selectedRouteId || routing.selectedRouteId || 'host';
  const selectedRoute = routes.find((route) => route.id === selectedRouteId) || null;

  return {
    mode: state.mode || 'guide',
    threadMode: state.threadMode || 'per_lesson',
    focus: state.focus,
    xp: { ...xp, ...levelInfo },
    streak: state.streak || { currentStreak: 0, longestStreak: 0 },
    dshSyncedAt: state.dshSyncedAt,
    updatedAt: state.updatedAt,
    dueCount,
    dueReviews: dueReviews.slice(0, 30),
    pendingProposals: Object.values(state.proposals || {}).filter((p) => p && p.status === 'pending'),
    memoryGlobal: state.memoryGlobal || '',
    memoryPatterns: state.memoryPatterns || {},
    courses,
    ledger: store.readLedger(),
    modelRouting: {
      selectedRouteId,
      selectedRoute,
      routes,
      updatedAt: state.modelRouting?.updatedAt || null,
    },
    capabilities: computeCapabilities(process.env, routes),
    councilSummary: store.getLatestCouncilSummary(),
    turnCount: Object.keys(state.turns || {}).length,
  };
}

function buildLessonDetail(state, lessonId) {
  const found = findLessonInState(state, lessonId);
  if (!found) return null;
  const { course, section, lesson } = found;
  const concepts = (lesson.concepts || []).map((c, idx) => {
    const raw = lesson.conceptMastery ? lesson.conceptMastery[String(idx)] : undefined;
    return {
      index: idx,
      title: c.title,
      description: c.description || '',
      mastery: typeof raw === 'number' ? Number(raw.toFixed(3)) : null,
    };
  });
  const weakest = getWeakestConcept(lesson);
  return {
    courseId: course.id,
    courseTitle: course.title,
    sectionTitle: section.title,
    lesson: {
      id: lesson.id,
      title: lesson.title,
      kind: lesson.kind === 'exam' || (lesson.title || '').includes('章节测验') ? 'exam' : 'study',
      status: lesson.status || 'available',
      mastery: lesson.mastery == null ? null : Number(lesson.mastery.toFixed(3)),
      attempts: lesson.attempts || 0,
      correctCount: lesson.correctCount || 0,
      summary: lesson.summary || '',
      body: lesson.body || '',
      concepts,
      weakestConcept: weakest,
      notes: lesson.notes || [],
      friction: lesson.friction || [],
      fsrs: lesson.fsrs || normalizeReviewCard(lesson),
      dueAt: lesson.dueAt || null,
      completedAt: lesson.completedAt || null,
      memory: lesson.memory || null,
    },
    artifacts: state.artifacts?.[lesson.id] || [],
    proposal: state.proposals?.[lesson.id] || null,
    threads: Array.isArray(state.lessonThreads?.[lesson.id])
      ? state.lessonThreads[lesson.id].filter((t) => t && t.conversationId)
      : [],
    courseMemory: state.memoryPatterns?.[course.id] || '',
    globalMemory: state.memoryGlobal || '',
  };
}

function resolveTargetLessonId(explicitId) {
  if (explicitId) return explicitId;
  if (store.state.focus?.lessonId) return store.state.focus.lessonId;
  const firstCourse = store.state.courses[0];
  return firstCourse?.sections?.[0]?.lessons?.[0]?.id || null;
}

const server = new McpServer(
  { name: 'study-studio', version: '1.1.0' },
  { capabilities: { resources: {}, tools: {} } }
);

// Intercept registerTool so every tool automatically reloads stale disk state
// and exposes its handler to the standalone HTTP web bridge.
const stateWriters = new Set([
  'study_open_studio',
  'study_get_lesson',
  'study_define_concepts',
  'study_record_answer',
  'study_propose_mastery',
  'study_resolve_proposal',
  'study_record_review',
  'study_add_artifact',
  'study_save_note',
  'study_report_friction',
  'study_remember',
  'study_set_mode',
  'study_import_folder',
  'study_import_starter',
  'study_import_markdown',
  'study_update_ledger',
  'study_app_focus',
  'study_app_sync_dsh',
  'study_app_delete_note',
  'study_app_delete_course',
  'study_app_set_thread_mode',
  'study_app_register_thread',
  'study_app_set_model_route',
  'study_prepare_turn',
  'study_submit_turn',
  'study_council_prepare',
  'study_app_council',
]);
const toolHandlers = new Map();
const _origRegisterTool = server.registerTool.bind(server);
server.registerTool = (name, config, handler) => {
  const wrappedHandler = async (toolArgs = {}, extra = {}) => {
    if (name === 'study_open_studio' && !standaloneWebServer) {
      // A different MCP client may have owned the listener and since exited.
      openingPanel ??= startStandaloneWebBridge().finally(() => { openingPanel = null; });
      await openingPanel;
    }
    if (stateWriters.has(name)) return store.withWriteTransaction(() => handler(toolArgs, extra));
    store.state = store.readState();
    return handler(toolArgs, extra);
  };
  toolHandlers.set(name, { handler: wrappedHandler, schema: z.object(config.inputSchema || {}).strict() });
  return _origRegisterTool(name, config, wrappedHandler);
};

// 1. Register MCP App UI Resource
server.registerResource(
  'Study Studio App',
  APP_URI,
  {
    description: 'Antigravity Study Studio interactive learning panel',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const htmlPath = getAppHtmlPath();
    if (!fs.existsSync(htmlPath)) {
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: `<!doctype html><html><body style="font-family:sans-serif;padding:20px"><h3>Study Studio UI 未构建</h3><p>找不到 ${htmlPath}</p></body></html>`,
          },
        ],
      };
    }
    const html = fs.readFileSync(htmlPath, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  }
);

// 2. Entrypoint Tool: open / drive the Studio UI
const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: '学习工作台' },
      { type: 'global', title: '学习工作台' },
    ],
  },
};

server.registerTool(
  'study_open_studio',
  {
    title: '学习工作台',
    description:
      '打开或刷新 Antigravity 专属学习工作台（三栏交互面板：课程树/掌握度/黑板/概念图/康奈尔笔记/FSRS 复习/10周实操台账）。可选传入 courseId、lessonId、tab 直接定位视图。',
    inputSchema: {
      courseId: z.string().optional().describe('要切换的课程 ID（如 ai-10）'),
      lessonId: z.string().optional().describe('要聚焦的课时 ID（如 ai-10:1:2）'),
      tab: z
        .enum([
          'lesson',
          'concepts',
          'notes',
          'blackboard',
          'ledger',
          'review',
          'import',
          'orca',
          'hub',
          'dispatch',
          'council',
          'interview',
        ])
        .optional()
        .describe('默认打开的标签页'),
    },
    _meta: PANE_META,
  },
  async (args = {}) => {
    if (args.lessonId) {
      const found = findLessonInState(store.state, args.lessonId);
      if (found) {
        store.state.focus = { courseId: found.course.id, lessonId: found.lesson.id };
        store.writeState();
      }
    } else if (args.courseId) {
      const c = store.state.courses.find((x) => x.id === args.courseId);
      if (c) {
        const first =
          c.sections?.flatMap((s) => s.lessons || []).find((l) => l.status === 'in_progress') ||
          c.sections?.flatMap((s) => s.lessons || []).find((l) => l.status === 'available') ||
          c.sections?.[0]?.lessons?.[0];
        if (first) {
          store.state.focus = { courseId: c.id, lessonId: first.id };
          store.writeState();
        }
      }
    }

    const catalog = buildCatalogPayload(store.state);
    const focusLessonId = store.state.focus?.lessonId;
    const focusDetail = focusLessonId ? buildLessonDetail(store.state, focusLessonId) : null;
    const activeCourse = catalog.courses.find((c) => c.id === store.state.focus?.courseId);
    const routing = store.getModelRouting();
    const enabledCaps = Object.entries(CAPABILITIES)
      .filter(([, value]) => value && typeof value === 'object' && value.enabled)
      .map(([key]) => key);

    const summaryText = [
      `已打开「学习工作台」`,
      activeCourse
        ? `当前课程：${activeCourse.title}（${activeCourse.progress.pct}%，${activeCourse.progress.mastered}/${activeCourse.progress.total} 课已通关）`
        : `共有 ${catalog.courses.length} 门课程`,
      focusDetail
        ? `当前聚焦：${focusDetail.lesson.title}（掌握度 ${focusDetail.lesson.mastery != null ? Math.round(focusDetail.lesson.mastery * 100) + '%' : '未开始'}）`
        : '',
      `显式模型路由：${routing.selectedRoute?.label || routing.selectedRouteId}${
        routing.selectedRoute?.model ? ` · ${routing.selectedRoute.model}` : ''
      }`,
      `XP：${catalog.xp.total}（Lv.${catalog.xp.level}）｜连续打卡 ${catalog.streak.currentStreak} 天｜到期复习 ${catalog.dueCount} 项`,
      `已开启能力：${enabledCaps.join(' / ')}`,
      webUrl ? `独立面板：${webUrl}` : '独立面板未启用或端口冲突，请检查 STUDY_DISABLE_WEB 和 STUDY_WEB_PORT。',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: {
        initialTab: args.tab || 'lesson',
        catalog,
        focusDetail,
        telemetry: await getOptionalTelemetrySnapshot(),
        ...buildRuntimePayload(),
      },
    };
  }
);

// 3. Model + App Tools (Full Pedagogical Loop)

server.registerTool(
  'study_get_snapshot',
  {
    title: '获取学习快照',
    description:
      '开课前或答疑前调用：一次性返回当前聚焦课时、最弱知识组件(KC)、卡点、学习者画像/记忆、待决掌握度提案、FSRS 到期复习清单，以及 10 周实操台账当前周未完成项。',
    inputSchema: {
      courseId: z.string().optional(),
    },
  },
  async ({ courseId } = {}) => {
    const targetCourseId = courseId || store.state.focus?.courseId || store.state.courses[0]?.id;
    const focusId = store.state.focus?.lessonId;
    const focusFound = focusId ? findLessonInState(store.state, focusId) : null;
    const due = collectDueReviews(store.state).filter((x) => x.isDue);
    const ledger = store.readLedger();
    const doingWeek = ledger?.weeks?.find((w) => w.status === 'doing') || ledger?.weeks?.find((w) => w.status === 'todo');

    const snapshot = {
      mode: store.state.mode || 'guide',
      xp: { ...store.state.xp, ...computeLevel(store.state.xp?.total || 0) },
      streak: store.state.streak,
      focus: focusFound
        ? {
            courseId: focusFound.course.id,
            courseTitle: focusFound.course.title,
            sectionTitle: focusFound.section.title,
            lessonId: focusFound.lesson.id,
            lessonTitle: focusFound.lesson.title,
            status: focusFound.lesson.status,
            mastery: focusFound.lesson.mastery,
            attempts: focusFound.lesson.attempts || 0,
            concepts: (focusFound.lesson.concepts || []).map((c, i) => ({
              index: i,
              title: c.title,
              mastery: focusFound.lesson.conceptMastery?.[String(i)] ?? null,
            })),
            weakestConcept: getWeakestConcept(focusFound.lesson),
            recentFriction: (focusFound.lesson.friction || []).slice(-3),
            pendingProposal: store.state.proposals?.[focusFound.lesson.id] || null,
          }
        : null,
      memoryGlobal: store.state.memoryGlobal || '',
      courseMemory: targetCourseId ? store.state.memoryPatterns?.[targetCourseId] || '' : '',
      dueCount: due.length,
      dueTop: due.slice(0, 5).map((d) => ({
        lessonId: d.lessonId,
        lessonTitle: d.lessonTitle,
        retrievability: d.retrievability,
        overdueHours: d.overdueHours,
      })),
      ledgerSummary: ledger
        ? {
            goal: ledger.goal,
            stats: ledger.stats,
            currentWeek: doingWeek
              ? {
                  w: doingWeek.w,
                  name: doingWeek.name,
                  pendingItems: doingWeek.items.filter((i) => i.status !== 'done'),
                }
              : null,
          }
        : null,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  'study_get_lesson',
  {
    title: '读取课时全文与详情',
    description: '读取指定课时的 Markdown 正文、知识点(KC)掌握度、笔记、卡点与黑板产物。不传 lessonId 时读取当前聚焦课时。',
    inputSchema: {
      lessonId: z.string().optional(),
      setFocus: z.boolean().optional().describe('是否同时把面板聚焦切换到此课时，默认 true'),
    },
  },
  async ({ lessonId, setFocus = true } = {}) => {
    const id = resolveTargetLessonId(lessonId);
    const detail = buildLessonDetail(store.state, id);
    if (!detail) {
      return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    }
    if (setFocus) {
      store.state.focus = { courseId: detail.courseId, lessonId: detail.lesson.id };
      store.writeState();
    }
    const text = [
      `# ${detail.lesson.title} (${detail.lesson.id})`,
      `课程：${detail.courseTitle} > ${detail.sectionTitle}`,
      `状态：${detail.lesson.status} | 掌握度：${detail.lesson.mastery != null ? Math.round(detail.lesson.mastery * 100) + '%' : '未开始'} | 答题次数：${detail.lesson.attempts}`,
      detail.lesson.weakestConcept
        ? `最弱概念：⚡ ${detail.lesson.weakestConcept.title} (${Math.round(detail.lesson.weakestConcept.mastery * 100)}%)`
        : '知识组件：尚未拆解（可调用 study_define_concepts 提炼 2–7 个概念）',
      '',
      '## 课时正文',
      detail.lesson.body || '(空)',
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: detail,
    };
  }
);

server.registerTool(
  'study_get_routes',
  {
    title: '查询显式模型路由',
    description:
      '只读返回顶栏可选的模型路由（宿主模型与已配置凭据的 API 路由）及当前显式选择。不会发起任何模型请求，也不会泄露密钥。',
    inputSchema: {},
  },
  async () => {
    const routing = store.getModelRouting();
    const text = [
      `当前显式路由：${routing.selectedRoute?.label || routing.selectedRouteId}`,
      '',
      '可用路由：',
      ...routing.routes.map(
        (route) =>
          `- ${route.icon} ${route.label} · ${route.model}｜${route.available ? '可用' : `未配置（${route.unavailableReason || '缺少凭据'}）`}`
      ),
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { modelRouting: routing, routes: routing.routes },
    };
  }
);

server.registerTool(
  'study_prepare_turn',
  {
    title: '准备宿主回合（持久幂等交接）',
    description:
      '在调用任何模型之前调用：把当前课时上下文、显式模型路由、提示词与幂等键持久化为一个回合包。相同 idempotencyKey 重复准备会返回同一回合；进程重启后仍可继续。不会自行调用模型。',
    inputSchema: {
      kind: z
        .enum(['tutor', 'interview', 'ptt', 'custom'])
        .optional()
        .describe('回合类型，默认 tutor'),
      lessonId: z.string().optional().describe('课时 ID，默认当前聚焦课时'),
      prompt: z.string().optional().describe('本回合任务；tutor 类型可省略并使用默认授课提示词'),
      routeId: z.string().optional().describe('显式路由 ID；省略则使用顶栏当前选择'),
      context: z.record(z.any()).optional().describe('宿主附加的只读上下文'),
      idempotencyKey: z
        .string()
        .min(1)
        .max(160)
        .optional()
        .describe('准备幂等键；建议宿主每次任务生成一次并在重试时复用'),
      expectedRevision: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('可选乐观锁：已有回合的 revision 必须与之一致，否则拒绝'),
    },
  },
  async (args = {}) => {
    try {
      const result = store.prepareTurn(args);
      const turn = result.turn;
      return {
        content: [
          {
            type: 'text',
            text: [
              `${result.deduplicated ? '♻️ 幂等复用' : '✅ 已准备'}回合 ${turn.id}（revision=${turn.revision ?? 0}）`,
              `路由：${turn.routeLabel}${turn.model ? ` · ${turn.model}` : ''}`,
              `课时：${turn.lessonId || '未绑定'}`,
              `提交时调用 study_submit_turn(turnId="${turn.id}", expectedRevision=${turn.revision ?? 0}, idempotencyKey="...", result={...})`,
            ].join('\n'),
          },
        ],
        structuredContent: {
          turn,
          deduplicated: result.deduplicated,
          routing: result.routing,
        },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `准备回合失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_submit_turn',
  {
    title: '提交宿主回合结果（幂等）',
    description:
      '模型完成后调用：按 turnId 提交一次结果并持久化。完全相同的重复提交返回首次结果（deduplicated=true）；内容不同则拒绝覆盖。四狼会诊的每个角色回合均为独立 turn，四狼交齐后自动本地合议。',
    inputSchema: {
      turnId: z.string().min(1),
      idempotencyKey: z
        .string()
        .min(1)
        .max(160)
        .optional()
        .describe('提交幂等键；同一回合重试时复用'),
      expectedRevision: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('可选乐观锁：必须与回合当前 revision 一致'),
      status: z.enum(['completed', 'failed']).optional(),
      result: z
        .object({
          text: z.string().optional(),
          verdict: z.string().optional(),
          strengths: z.array(z.string()).optional(),
          gaps: z.array(z.string()).optional(),
          nextStep: z.string().optional(),
          score: z.number().min(0).max(10).optional(),
          reviewer: z.string().optional(),
          routeId: z.string().optional(),
          usage: z
            .object({
              tokens: z.number().optional(),
              costCny: z.number().optional(),
              seconds: z.number().optional(),
            })
            .passthrough()
            .optional(),
          error: z.string().optional(),
        })
        .passthrough()
        .optional(),
    },
  },
  async (args = {}) => {
    try {
      const result = store.submitTurn(args);
      const turn = result.turn;
      return {
        content: [
          {
            type: 'text',
            text: [
              result.deduplicated
                ? `♻️ 幂等复用：回合 ${turn.id} 已提交，本次未重复写入`
                : `✅ 已提交回合 ${turn.id}（${turn.outcome}，revision=${turn.revision ?? 0}）`,
              result.council
                ? `四狼会诊：${result.council.status}（${result.council.synthesis?.verdict || '等待其余角色'}）`
                : '',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ],
        structuredContent: {
          turn,
          deduplicated: result.deduplicated,
          council: result.council || null,
          catalog: buildCatalogPayload(store.state),
        },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `提交回合失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_council_prepare',
  {
    title: '召集四狼教子多模型会诊',
    description:
      '把学习者的问题与作答拆成四个独立审阅回合（断因狼/反例狼/落地狼/验收狼），按显式路由分派；只准备回合包，不自行调用任何模型。宿主或用户把每个回合交给对应模型后，用 study_submit_turn 回传，四狼交齐自动合议。',
    inputSchema: {
      question: z.string().min(1).max(4000).describe('学习者要解决的问题'),
      answer: z.string().max(8000).optional().describe('学习者的原始作答'),
      lessonId: z.string().optional(),
      routeIds: z
        .array(z.string())
        .max(4)
        .optional()
        .describe('显式指定四狼路由；可少于 4 个，按顺序循环分配'),
      idempotencyKey: z.string().min(1).max(160).optional(),
      requestId: z.string().min(1).max(160).optional().describe('idempotencyKey 的别名'),
    },
  },
  async (args = {}) => {
    if (!CAPABILITIES.council.enabled) {
      return gate('council', '四狼教子会诊');
    }
    try {
      const result = store.prepareCouncil(args);
      const council = result.council;
      return {
        content: [
          {
            type: 'text',
            text: [
              result.deduplicated ? '♻️ 幂等复用已有会诊' : '🐺 四狼已就位，回合包已持久化',
              `会诊：${council.id}`,
              ...council.roles.map(
                (role) =>
                  `- ${role.name}（${role.focus}）→ ${role.routeLabel} · 回合 ${role.turnId}`
              ),
              '把每个回合的 prompt 交给对应模型，再对每个 turn 调用 study_submit_turn。',
            ].join('\n'),
          },
        ],
        structuredContent: { council, deduplicated: result.deduplicated, routing: result.routing },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `准备会诊失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_get_council',
  {
    title: '读取四狼会诊状态',
    description: '读取指定或最近一次四狼会诊的角色进度、四个回合结果与本地合议结论。',
    inputSchema: {
      councilId: z.string().optional(),
    },
  },
  async ({ councilId } = {}) => {
    const council = store.getCouncilPayload(councilId);
    if (!council) {
      return { isError: true, content: [{ type: 'text', text: '尚无四狼会诊记录' }] };
    }
    const text = [
      `会诊 ${council.id}｜${council.status}`,
      `问题：${council.question}`,
      ...council.roles.map(
        (role) =>
          `- ${role.name}（${role.status}）${role.score != null ? ` ${role.score}/10` : ''}${
            role.verdict ? `：${role.verdict}` : ''
          }`
      ),
      council.synthesis ? `合议：${council.synthesis.verdict}（均分 ${council.synthesis.avgScore ?? '—'}）` : '合议：等待四狼交齐',
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { council, roles: WOLF_ROLES },
    };
  }
);

server.registerTool(
  'study_define_concepts',
  {
    title: '定义课时知识组件(KC)',
    description: '首次讲授某课时时，为其提炼 2–7 个核心知识组件（KC），用于逐概念 BKT 掌握度追踪和概念图渲染。',
    inputSchema: {
      lessonId: z.string().optional(),
      concepts: z
        .array(
          z.object({
            title: z.string().describe('简短概念名（2–10 字）'),
            description: z.string().describe('一句话清晰定义/判定标准'),
          })
        )
        .min(1)
        .max(10),
    },
  },
  async ({ lessonId, concepts }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) {
      return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    }
    const { course, lesson } = found;
    lesson.concepts = concepts.map((c) => ({ title: c.title.trim(), description: c.description.trim() }));
    if (!lesson.conceptMastery) lesson.conceptMastery = {};
    concepts.forEach((_, idx) => {
      if (typeof lesson.conceptMastery[String(idx)] !== 'number') {
        lesson.conceptMastery[String(idx)] = BKT_DEFAULTS.pInit;
      }
    });
    recomputeCourseStatuses(course);
    store.writeState();
    return {
      content: [
        {
          type: 'text',
          text: `已为「${lesson.title}」设定 ${concepts.length} 个知识组件：${concepts.map((c) => c.title).join('、')}`,
        },
      ],
      structuredContent: buildLessonDetail(store.state, lesson.id),
    };
  }
);

server.registerTool(
  'study_record_answer',
  {
    title: '记录作答并更新 BKT 掌握度',
    description:
      '学习者每次答题/复述/实操验证后调用：按 BKT 更新对应概念掌握度，自动判断是否解锁下一课(≥50%)或毕业入 FSRS 复习(≥90%)，奖励 XP 并记入练习区笔记。',
    inputSchema: {
      lessonId: z.string().optional(),
      concept: z.union([z.string(), z.number()]).optional().describe('概念名称或索引（强烈建议填写以精准更新对应 KC）'),
      correct: z.boolean().describe('是否过关/答对'),
      question: z.string().optional().describe('题目或检验问题'),
      learnerAnswer: z.string().optional().describe('学习者的原话回答'),
      rationale: z.string().optional().describe('判分理由与差哪一层'),
      score: z.number().min(0).max(10).optional().describe('vibe-learn 十分制打分（可选）'),
    },
  },
  async ({ lessonId, concept, correct, question, learnerAnswer, rationale, score }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) {
      return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    }
    const { course, lesson } = found;
    const prevMastery = lesson.mastery;
    const prevStatus = lesson.status;

    lesson.attempts = (lesson.attempts || 0) + 1;
    if (correct) lesson.correctCount = (lesson.correctCount || 0) + 1;
    lesson.lastAnsweredAt = new Date().toISOString();

    let updatedConceptTitle = null;
    let updatedConceptMastery = null;

    const cIdx = resolveConceptIndex(lesson, concept);
    if (cIdx >= 0) {
      if (!lesson.conceptMastery) lesson.conceptMastery = {};
      const prevC = lesson.conceptMastery[String(cIdx)];
      const nextC = updateBktMastery(prevC, correct);
      lesson.conceptMastery[String(cIdx)] = nextC;
      updatedConceptTitle = lesson.concepts[cIdx].title;
      updatedConceptMastery = nextC;
      lesson.mastery = computeLessonMastery(lesson);
    } else if (lesson.concepts?.length) {
      // No concept specified: apply to weakest concept
      const w = getWeakestConcept(lesson);
      if (w) {
        lesson.conceptMastery[String(w.index)] = updateBktMastery(w.mastery, correct);
        updatedConceptTitle = w.title;
        updatedConceptMastery = lesson.conceptMastery[String(w.index)];
        lesson.mastery = computeLessonMastery(lesson);
      }
    } else {
      lesson.mastery = updateBktMastery(lesson.mastery, correct);
    }

    let xpGained = correct ? 15 : 5;
    let graduated = false;
    let unlockedNext = false;

    if (lesson.mastery >= MASTER_THRESHOLD && !lesson.completedAt) {
      lesson.completedAt = new Date().toISOString();
      lesson.status = 'mastered';
      lesson.fsrs = scheduleFsrs(normalizeReviewCard(lesson), 3);
      lesson.dueAt = lesson.fsrs.dueAt;
      xpGained += 50;
      graduated = true;
    } else if (lesson.mastery >= UNLOCK_THRESHOLD && (prevMastery == null || prevMastery < UNLOCK_THRESHOLD)) {
      unlockedNext = true;
    }

    recomputeCourseStatuses(course);
    awardXp(store.state, xpGained);

    // Record into practice notes automatically
    if (question || learnerAnswer || rationale) {
      if (!Array.isArray(lesson.notes)) lesson.notes = [];
      const mark = correct ? '✓ correct' : '✗ incorrect';
      const scoreTag = score != null ? ` [${score}/10]` : '';
      lesson.notes.push({
        id: `${lesson.id}:n${lesson.notes.length}-${Date.now().toString(36)}`,
        zone: 'practice',
        title: question || (updatedConceptTitle ? `检验：${updatedConceptTitle}` : '随堂练习'),
        text: [
          question ? question : '',
          learnerAnswer ? `作答：${learnerAnswer} — ${mark}${scoreTag}` : `${mark}${scoreTag}`,
          rationale ? `评语：${rationale}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        source: 'ai',
        quote: null,
        at: new Date().toISOString(),
      });
    }

    store.writeState();

    const weakestAfter = getWeakestConcept(lesson);
    const canPropose =
      !graduated &&
      lesson.status !== 'mastered' &&
      lesson.mastery >= PROPOSAL_THRESHOLD;

    const msg = [
      `${correct ? '✓ 答对' : '✗ 未过关'}（+${xpGained} XP）`,
      updatedConceptTitle
        ? `概念「${updatedConceptTitle}」掌握度 → ${Math.round(updatedConceptMastery * 100)}%`
        : '',
      `本课总掌握度：${Math.round(lesson.mastery * 100)}%（${prevStatus} → ${lesson.status}）`,
      unlockedNext ? '🔓 已达 50%，下一课已解锁！' : '',
      graduated ? `👑 已达 90%，本课毕业！已排入 FSRS 间隔复习（${lesson.fsrs.intervalDays} 天后）` : '',
      canPropose ? '💡 已达 85%+，可通过费曼复述后调用 study_propose_mastery 提议提前通关。' : '',
      weakestAfter ? `当前最弱项：⚡ ${weakestAfter.title}（${Math.round(weakestAfter.mastery * 100)}%）` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      content: [{ type: 'text', text: msg }],
      structuredContent: {
        lessonId: lesson.id,
        correct,
        xpGained,
        mastery: lesson.mastery,
        status: lesson.status,
        graduated,
        unlockedNext,
        canPropose,
        weakestConcept: weakestAfter,
        catalog: buildCatalogPayload(store.state),
        detail: buildLessonDetail(store.state, lesson.id),
      },
    };
  }
);

server.registerTool(
  'study_propose_mastery',
  {
    title: '提议提前毕业（费曼提案）',
    description: '当课时掌握度 ≥85% 且学习者用自己的话讲清核心机制时，发起提前毕业提案，等待学习者在界面或对话中确认。',
    inputSchema: {
      lessonId: z.string().optional(),
      reason: z.string().describe('提议毕业的证据（学习者讲清了什么）'),
      summary: z.string().optional().describe('一句话课程总结'),
    },
  },
  async ({ lessonId, reason, summary }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    const { lesson } = found;
    if (!store.state.proposals) store.state.proposals = {};
    const proposal = {
      id: `prop-${Date.now().toString(36)}`,
      lessonId: lesson.id,
      lessonTitle: lesson.title,
      mastery: lesson.mastery,
      reason,
      summary: summary || lesson.summary || '',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.state.proposals[lesson.id] = proposal;
    store.writeState();
    return {
      content: [{ type: 'text', text: `已为「${lesson.title}」提交提前毕业提案，等待学习者确认。` }],
      structuredContent: { proposal, catalog: buildCatalogPayload(store.state) },
    };
  }
);

server.registerTool(
  'study_resolve_proposal',
  {
    title: '批准或拒绝毕业提案',
    description: '学习者确认同意或拒绝提前毕业提案后调用。同意则本课毕业(mastered)并排入 FSRS 复习队列。',
    inputSchema: {
      lessonId: z.string().optional(),
      decision: z.enum(['approve', 'reject']),
    },
  },
  async ({ lessonId, decision }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    const { course, lesson } = found;
    const prop = store.state.proposals?.[lesson.id];
    if (prop) {
      prop.status = decision === 'approve' ? 'approved' : 'rejected';
      prop.resolvedAt = new Date().toISOString();
    }
    if (decision === 'approve') {
      lesson.mastery = Math.max(lesson.mastery || 0, 0.95);
      for (let i = 0; i < (lesson.concepts || []).length; i++) {
        lesson.conceptMastery[String(i)] = Math.max(lesson.conceptMastery[String(i)] || 0, 0.92);
      }
      lesson.completedAt = lesson.completedAt || new Date().toISOString();
      lesson.status = 'mastered';
      if (prop?.summary) lesson.summary = prop.summary;
      lesson.fsrs = scheduleFsrs(normalizeReviewCard(lesson), 3);
      lesson.dueAt = lesson.fsrs.dueAt;
      recomputeCourseStatuses(course);
      awardXp(store.state, 40);
    }
    store.writeState();
    return {
      content: [
        {
          type: 'text',
          text:
            decision === 'approve'
              ? `👑 提案已通过！「${lesson.title}」已毕业（+40 XP），已加入 FSRS 间隔复习队列（${lesson.fsrs.intervalDays} 天后复习）。`
              : `已拒绝提案，继续打磨「${lesson.title}」。`,
        },
      ],
      structuredContent: {
        decision,
        catalog: buildCatalogPayload(store.state),
        detail: buildLessonDetail(store.state, lesson.id),
      },
    };
  }
);

server.registerTool(
  'study_record_review',
  {
    title: '记录 FSRS 间隔复习打分',
    description: '对已毕业/到期课时进行 FSRS-5 复习评分：1=again(重来), 2=hard(困难), 3=good(良好), 4=easy(简单)。',
    inputSchema: {
      lessonId: z.string(),
      rating: z.union([z.number().int().min(1).max(4), z.enum(['again', 'hard', 'good', 'easy'])]),
    },
  },
  async ({ lessonId, rating }) => {
    const found = findLessonInState(store.state, lessonId);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${lessonId}` }] };
    const { lesson } = found;
    const map = { again: 1, hard: 2, good: 3, easy: 4 };
    const rNum = typeof rating === 'number' ? rating : map[rating] || 3;
    const prev = normalizeReviewCard(lesson);
    const next = scheduleFsrs(prev, rNum);
    lesson.fsrs = next;
    lesson.dueAt = next.dueAt;
    awardXp(store.state, rNum === 1 ? 8 : 20);
    store.writeState();

    const labels = { 1: '重来', 2: '困难', 3: '良好', 4: '简单' };
    return {
      content: [
        {
          type: 'text',
          text: `FSRS 复习已记录「${lesson.title}」→ 评分：${labels[rNum]}｜下次复习：${next.intervalDays} 天后（稳定度 S=${next.stability}，难度 D=${next.difficulty}）`,
        },
      ],
      structuredContent: {
        lessonId: lesson.id,
        fsrs: next,
        catalog: buildCatalogPayload(store.state),
      },
    };
  }
);

server.registerTool(
  'study_add_artifact',
  {
    title: '往黑板添加互动产物',
    description:
      '向当前课时黑板沉淀结构化学习产物：quiz(互动选择题)、guess(先猜后讲)、compare(对比表)、diagram(Mermaid流程图)、code(代码逐行导读)。',
    inputSchema: {
      lessonId: z.string().optional(),
      artifactType: z.enum(['quiz', 'guess', 'compare', 'diagram', 'code']),
      title: z.string(),
      data: z.record(z.any()).describe('产物内容对象，例如 quiz 含 question/options/answer/concept/explanation；compare 含 headers/rows；diagram 含 mermaid；code 含 language/code/annotations'),
    },
  },
  async ({ lessonId, artifactType, title, data }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    if (!store.state.artifacts) store.state.artifacts = {};
    if (!Array.isArray(store.state.artifacts[id])) store.state.artifacts[id] = [];

    const hash = crypto
      .createHash('sha1')
      .update(JSON.stringify({ artifactType, title, data }))
      .digest('hex')
      .slice(0, 12);

    const artifact = {
      id: `${artifactType}-${hash}`,
      artifactType,
      title,
      createdAt: new Date().toISOString(),
      hash,
      data: { artifactType, title, ...data },
    };

    const idx = store.state.artifacts[id].findIndex((a) => a.id === artifact.id);
    if (idx >= 0) store.state.artifacts[id][idx] = artifact;
    else store.state.artifacts[id].push(artifact);

    store.writeState();
    return {
      content: [{ type: 'text', text: `已在「${found.lesson.title}」黑板添加 ${artifactType} 产物：${title}` }],
      structuredContent: {
        artifact,
        detail: buildLessonDetail(store.state, id),
      },
    };
  }
);

server.registerTool(
  'study_save_note',
  {
    title: '保存康奈尔笔记',
    description: '向课时保存康奈尔笔记（zone: record 核心要点 / practice 练习复盘 / cue 疑问卡点）。',
    inputSchema: {
      lessonId: z.string().optional(),
      zone: z.enum(['record', 'practice', 'cue']).default('record'),
      title: z.string(),
      text: z.string(),
      quote: z.string().optional(),
    },
  },
  async ({ lessonId, zone = 'record', title, text, quote }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    if (!Array.isArray(found.lesson.notes)) found.lesson.notes = [];
    const note = {
      id: `${id}:n${found.lesson.notes.length}-${Date.now().toString(36)}`,
      zone,
      title,
      text,
      source: 'user',
      quote: quote || null,
      at: new Date().toISOString(),
    };
    found.lesson.notes.push(note);
    store.writeState();
    return {
      content: [{ type: 'text', text: `已保存笔记到「${found.lesson.title}」(${zone})：${title}` }],
      structuredContent: { note, detail: buildLessonDetail(store.state, id) },
    };
  }
);

server.registerTool(
  'study_report_friction',
  {
    title: '记录学习卡点',
    description: '静默记录学习者的困惑/阻塞/沮丧点；当同一课出现 2 次及以上卡点时提示自动降级为大白话(simple)模式。',
    inputSchema: {
      lessonId: z.string().optional(),
      category: z.enum(['confused', 'blocked', 'frustrated', 'misconception']).default('confused'),
      summary: z.string().describe('卡点一句话摘要'),
    },
  },
  async ({ lessonId, category = 'confused', summary }) => {
    const id = resolveTargetLessonId(lessonId);
    const found = findLessonInState(store.state, id);
    if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${id}` }] };
    if (!Array.isArray(found.lesson.friction)) found.lesson.friction = [];
    found.lesson.friction.push({ category, summary, at: new Date().toISOString() });
    const shouldDowngrade = found.lesson.friction.length >= 2;
    if (shouldDowngrade) {
      store.state.mode = 'simple';
    }
    store.writeState();
    return {
      content: [
        {
          type: 'text',
          text: shouldDowngrade
            ? `已记录卡点（本课累计 ${found.lesson.friction.length} 次），已自动切换为「大白话降级模式 (simple)」。`
            : `已记录卡点（${category}）：${summary}`,
        },
      ],
      structuredContent: { shouldDowngrade, mode: store.state.mode, frictionCount: found.lesson.friction.length },
    };
  }
);

server.registerTool(
  'study_remember',
  {
    title: '更新学习者记忆',
    description: '持久化学习者偏好、背景或课程级思维模式（scope: global / course / lesson）。',
    inputSchema: {
      scope: z.enum(['global', 'course', 'lesson']),
      targetId: z.string().optional().describe('scope=course 时填 courseId，scope=lesson 时填 lessonId'),
      content: z.string(),
      append: z.boolean().optional().default(true),
    },
  },
  async ({ scope, targetId, content, append = true }) => {
    if (scope === 'global') {
      store.state.memoryGlobal =
        append && store.state.memoryGlobal ? `${store.state.memoryGlobal}\n${content}` : content;
    } else if (scope === 'course') {
      const cid = targetId || store.state.focus?.courseId;
      if (!cid) return { isError: true, content: [{ type: 'text', text: '缺少 courseId' }] };
      if (!store.state.memoryPatterns) store.state.memoryPatterns = {};
      store.state.memoryPatterns[cid] =
        append && store.state.memoryPatterns[cid] ? `${store.state.memoryPatterns[cid]}\n${content}` : content;
    } else {
      const lid = resolveTargetLessonId(targetId);
      const found = findLessonInState(store.state, lid);
      if (!found) return { isError: true, content: [{ type: 'text', text: `未找到课时：${lid}` }] };
      found.lesson.memory = append && found.lesson.memory ? `${found.lesson.memory}\n${content}` : content;
    }
    store.writeState();
    return { content: [{ type: 'text', text: `已更新 ${scope} 记忆。` }] };
  }
);

server.registerTool(
  'study_set_mode',
  {
    title: '切换教学风格模式',
    description: '切换导师教学模式：guide(引导追问) / direct(直讲精炼) / practice(代码与项目实战) / simple(降级大白话)。',
    inputSchema: {
      mode: z.enum(['guide', 'direct', 'practice', 'simple']),
    },
  },
  async ({ mode }) => {
    store.state.mode = mode;
    store.writeState();
    const names = { guide: '引导模式', direct: '直讲模式', practice: '实战模式', simple: '大白话降级模式' };
    return {
      content: [{ type: 'text', text: `教学风格已切换为：${names[mode]} (${mode})` }],
      structuredContent: { mode },
    };
  }
);

server.registerTool(
  'study_import_folder',
  {
    title: '导入本地文件夹为课程',
    description: '把本地 Markdown 文件夹扫描导入为结构化课程（自动分章、排课时、附章节测验）。',
    inputSchema: {
      folderPath: z.string().describe('本地文件夹绝对路径'),
      title: z.string().optional().describe('课程名称'),
      courseId: z.string().optional(),
    },
  },
  async ({ folderPath, title, courseId }) => {
    try {
      const course = store.importFolder({ folderPath, title, courseId });
      const lessonCount = course.sections.reduce((acc, s) => acc + s.lessons.length, 0);
      return {
        content: [
          {
            type: 'text',
            text: `已导入文件夹课程「${course.title}」（${course.sections.length} 章，${lessonCount} 节）`,
          },
        ],
        structuredContent: {
          courseId: course.id,
          catalog: buildCatalogPayload(store.state),
          focusDetail: buildLessonDetail(store.state, store.state.focus?.lessonId),
        },
      };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `导入失败：${e.message}` }] };
    }
  }
);

server.registerTool(
  'study_import_starter',
  { title: '载入三课入门课程', description: '幂等载入内置课程，保留已有进度。', inputSchema: {} },
  async () => {
    const course = store.importStarterCourse();
    return {
      content: [{ type: 'text', text: course.title }],
      structuredContent: {
        courseId: course.id,
        catalog: buildCatalogPayload(store.state),
        focusDetail: buildLessonDetail(store.state, store.state.focus?.lessonId),
      },
    };
  }
);

server.registerTool(
  'study_import_markdown',
  {
    title: '导入 Markdown 文本为课程',
    description: '把一段 Markdown 文本按标题切分成结构化课程。',
    inputSchema: {
      title: z.string(),
      markdown: z.string(),
      courseId: z.string().optional(),
    },
  },
  async ({ title, markdown, courseId }) => {
    const course = store.importMarkdown({ title, markdown, courseId });
    const lessonCount = course.sections.reduce((acc, s) => acc + s.lessons.length, 0);
    return {
      content: [
        {
          type: 'text',
          text: `已创建课程「${course.title}」（${course.sections.length} 章，${lessonCount} 节）`,
        },
      ],
      structuredContent: {
        courseId: course.id,
        catalog: buildCatalogPayload(store.state),
        focusDetail: buildLessonDetail(store.state, store.state.focus?.lessonId),
      },
    };
  }
);

server.registerTool(
  'study_update_ledger',
  {
    title: '更新 10 周实操台账项',
    description: '直接更新 ${STUDY_WORKSPACE}/course-progress.json 中某一周某一项的实操完成状态（done / pending / blocked）。',
    inputSchema: {
      week: z.string().describe('周次代码，如 W4'),
      itemIndex: z.number().int().min(0).describe('该周第几项（从 0 开始）'),
      status: z.enum(['done', 'pending', 'blocked']),
      note: z.string().optional().describe('验收记录或阻塞原因'),
    },
  },
  async ({ week, itemIndex, status, note }) => {
    const res = store.updateLedgerItem(week, itemIndex, status, note);
    if (!res.ok) {
      return { isError: true, content: [{ type: 'text', text: res.message }] };
    }
    if (status === 'done') {
      awardXp(store.state, 30);
      store.writeState();
    }
    return {
      content: [
        {
          type: 'text',
          text: `已更新台账 ${res.week} ·「${res.itemTitle}」→ ${status}${status === 'done' ? '（+30 XP）' : ''}`,
        },
      ],
      structuredContent: {
        ...res,
        catalog: buildCatalogPayload(store.state),
      },
    };
  }
);

// 4. App-only Internal Tools (Hidden from model, zero model token overhead)
const APP_ONLY = { ui: { visibility: ['app'] } };

server.registerTool(
  'study_app_set_model_route',
  {
    title: 'App Set Explicit Model Route',
    description: 'Persist the top-bar explicit model route selection. Rejects unknown or unconfigured routes.',
    inputSchema: {
      routeId: z.string().min(1),
    },
    _meta: APP_ONLY,
  },
  async ({ routeId }) => {
    try {
      const result = store.setModelRoute(routeId);
      return {
        content: [{ type: 'text', text: `显式路由已切换为 ${result.route.label}` }],
        structuredContent: {
          modelRouting: result.routing,
          catalog: buildCatalogPayload(store.state),
        },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `切换模型路由失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_ask',
  {
    title: 'App Ask Selected Model',
    description:
      'Explicit UI learning Q&A. On a non-host route the server calls that route directly and persists a turn; on the host route it returns a copyable turnId task instead. No URL or key is accepted from the page.',
    inputSchema: {
      action: z.enum(['start', 'poll', 'cancel', 'prepare_host']).optional(),
      routeId: z.string().max(64).optional().describe('显式路由别名；不接受 URL/密钥'),
      lessonId: z.string().max(160).optional(),
      question: z.string().max(4000).optional(),
      idempotencyKey: z.string().max(160).optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
      runId: z.string().max(80).optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ action = 'start', ...args } = {}) => {
    try {
      const routeId =
        args.routeId || store.getModelRouting().selectedRouteId || 'host';
      if (action === 'poll') {
        const { run } = pollRun(args.runId);
        return {
          content: [{ type: 'text', text: `模型运行 ${run.id}：${run.status}` }],
          structuredContent: { run },
        };
      }
      if (action === 'cancel') {
        const result = cancelRun(args.runId);
        return {
          content: [
            {
              type: 'text',
              text: result.canceled ? `已取消模型运行 ${result.run.id}` : `模型运行 ${result.run.id} 已结束`,
            },
          ],
          structuredContent: { run: result.run, canceled: result.canceled },
        };
      }
      if (action === 'prepare_host') {
        if (!args.question?.trim()) return { isError: true, content: [{ type: 'text', text: '请先写下学习问题' }] };
        const result = await prepareLearningHostTurn({
          store,
          routeId,
          lessonId: args.lessonId,
          question: args.question,
          idempotencyKey: args.idempotencyKey,
        });
        return {
          content: [
            {
              type: 'text',
              text: `📋 宿主任务已生成（turnId=${result.turn.id}）。复制任务交给宿主，完成后回填。`,
            },
          ],
          structuredContent: result,
        };
      }
      if (!args.question?.trim()) return { isError: true, content: [{ type: 'text', text: '请先写下学习问题' }] };
      const started = startLearningRun({
        store,
        routeId,
        lessonId: args.lessonId,
        question: args.question,
        idempotencyKey: args.idempotencyKey,
        timeoutMs: args.timeoutMs,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已启动真实模型问答：${started.route.label} · ${started.run.id}`,
          },
        ],
        structuredContent: started,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `学习问答失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_interview_text',
  {
    title: 'App Text Interview Turn',
    description:
      'Explicit UI text interview. Sends one question/answer pair to the explicitly selected non-host route, persists the turn, and returns a cancellable runId. Host route returns a copyable task with turnId.',
    inputSchema: {
      action: z.enum(['start', 'poll', 'cancel', 'prepare_host']).optional(),
      routeId: z.string().max(64).optional(),
      lessonId: z.string().max(160).optional(),
      question: z.string().max(4000).optional(),
      answer: z.string().max(8000).optional(),
      track: z.enum(['delivery', 'fde']).optional(),
      idempotencyKey: z.string().max(160).optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
      runId: z.string().max(80).optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ action = 'start', ...args } = {}) => {
    try {
      const routeId =
        args.routeId || store.getModelRouting().selectedRouteId || 'host';
      if (action === 'poll') {
        const { run } = pollRun(args.runId);
        return {
          content: [{ type: 'text', text: `面试文字运行 ${run.id}：${run.status}` }],
          structuredContent: { run },
        };
      }
      if (action === 'cancel') {
        const result = cancelRun(args.runId);
        return {
          content: [
            {
              type: 'text',
              text: result.canceled ? `已取消面试文字运行 ${result.run.id}` : `面试文字运行 ${result.run.id} 已结束`,
            },
          ],
          structuredContent: { run: result.run, canceled: result.canceled },
        };
      }
      if (!args.question?.trim() || !args.answer?.trim()) {
        return { isError: true, content: [{ type: 'text', text: '面试题与作答都不能为空' }] };
      }
      if (action === 'prepare_host') {
        const result = await prepareInterviewHostTurn({
          store,
          routeId,
          lessonId: args.lessonId,
          question: args.question,
          answer: args.answer,
          track: args.track,
          idempotencyKey: args.idempotencyKey,
        });
        return {
          content: [
            {
              type: 'text',
              text: `📋 面试宿主任务已生成（turnId=${result.turn.id}）。复制给宿主，完成后回填。`,
            },
          ],
          structuredContent: result,
        };
      }
      const started = startInterviewTextRun({
        store,
        routeId,
        lessonId: args.lessonId,
        question: args.question,
        answer: args.answer,
        track: args.track,
        idempotencyKey: args.idempotencyKey,
        timeoutMs: args.timeoutMs,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已启动真实文字面试：${started.route.label} · ${started.run.id}`,
          },
        ],
        structuredContent: started,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `文字面试失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_council',
  {
    title: 'App Four-Wolf Council',
    description:
      'UI bridge for the four-wolf council: prepare manual role turns, run the real 2-reviewer+1-summarizer council, poll or cancel it. The page only sends route aliases.',
    inputSchema: {
      action: z.enum(['state', 'prepare', 'run', 'poll', 'cancel']).optional(),
      question: z.string().max(4000).optional(),
      answer: z.string().max(8000).optional(),
      lessonId: z.string().max(160).optional(),
      routeIds: z.array(z.string()).max(4).optional(),
      reviewRouteIds: z.array(z.string()).max(2).optional(),
      summaryRouteId: z.string().max(64).optional(),
      idempotencyKey: z.string().max(160).optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
      runId: z.string().max(80).optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ action = 'state', ...args } = {}) => {
    if (!CAPABILITIES.council.enabled) return gate('council', '四狼教子会诊');
    try {
      if (action === 'poll') {
        const { run } = pollRun(args.runId);
        return {
          content: [{ type: 'text', text: `会诊运行 ${run.id}：${run.status}` }],
          structuredContent: { run, modelRouting: store.getModelRouting() },
        };
      }
      if (action === 'cancel') {
        const result = cancelRun(args.runId);
        return {
          content: [
            {
              type: 'text',
              text: result.canceled ? `已取消会诊运行 ${result.run.id}` : `会诊运行 ${result.run.id} 已结束`,
            },
          ],
          structuredContent: { run: result.run, canceled: result.canceled },
        };
      }
      if (action === 'prepare') {
        const result = store.prepareCouncil(args);
        return {
          content: [{ type: 'text', text: '四狼回合已准备' }],
          structuredContent: {
            council: result.council,
            deduplicated: result.deduplicated,
            modelRouting: result.routing,
          },
        };
      }
      if (action === 'run') {
        if (!args.question?.trim()) {
          return { isError: true, content: [{ type: 'text', text: '真实会诊需要一个待审问题' }] };
        }
        const started = startCouncilRun({
          store,
          question: args.question,
          answer: args.answer,
          lessonId: args.lessonId,
          reviewRouteIds: args.reviewRouteIds,
          summaryRouteId: args.summaryRouteId,
          idempotencyKey: args.idempotencyKey,
          timeoutMs: args.timeoutMs,
        });
        return {
          content: [
            {
              type: 'text',
              text: `已启动真实会诊：${started.routes.reviews.map((route) => route.label).join(' / ')} → ${started.routes.summary.label} · ${started.run.id}`,
            },
          ],
          structuredContent: {
            ...started,
            modelRouting: store.getModelRouting(),
          },
        };
      }
      const council = store.getCouncilPayload();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          council,
          modelRouting: store.getModelRouting(),
          capabilities: computeCapabilities(),
        },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `四狼会诊失败：${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_state',
  {
    title: 'App Get State',
    description: 'Fetch full catalog and current focus detail for UI.',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    const catalog = buildCatalogPayload(store.state);
    const focusDetail = store.state.focus?.lessonId
      ? buildLessonDetail(store.state, store.state.focus.lessonId)
      : null;
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        catalog,
        focusDetail,
        telemetry: await getOptionalTelemetrySnapshot(),
        ...buildRuntimePayload(),
      },
    };
  }
);

server.registerTool(
  'study_app_focus',
  {
    title: 'App Focus Lesson',
    description: 'Focus a course or lesson in the UI without triggering the LLM.',
    inputSchema: {
      courseId: z.string().optional(),
      lessonId: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ courseId, lessonId } = {}) => {
    if (lessonId) {
      const found = findLessonInState(store.state, lessonId);
      if (found) {
        store.state.focus = { courseId: found.course.id, lessonId: found.lesson.id };
        store.writeState();
      }
    } else if (courseId) {
      const c = store.state.courses.find((x) => x.id === courseId);
      if (c) {
        const target =
          c.sections?.flatMap((s) => s.lessons || []).find((l) => l.status === 'in_progress') ||
          c.sections?.flatMap((s) => s.lessons || []).find((l) => l.status === 'available') ||
          c.sections?.[0]?.lessons?.[0];
        if (target) {
          store.state.focus = { courseId: c.id, lessonId: target.id };
          store.writeState();
        }
      }
    }
    const catalog = buildCatalogPayload(store.state);
    const focusDetail = store.state.focus?.lessonId
      ? buildLessonDetail(store.state, store.state.focus.lessonId)
      : null;
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { catalog, focusDetail, telemetry: await getOptionalTelemetrySnapshot() },
    };
  }
);

server.registerTool(
  'study_app_sync_dsh',
  {
    title: 'App Sync From DSH',
    description: 'Non-destructively sync courses and mastery progress from DSH lookatstudy state.json.',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    const gated = gate('dshImport', 'DSH 进度导入');
    if (gated) return gated;
    const syncResult = store.syncFromDsh();
    const catalog = buildCatalogPayload(store.state);
    const focusDetail = store.state.focus?.lessonId
      ? buildLessonDetail(store.state, store.state.focus.lessonId)
      : null;
    return {
      content: [{ type: 'text', text: syncResult.message }],
      structuredContent: { syncResult, catalog, focusDetail },
    };
  }
);

server.registerTool(
  'study_app_delete_note',
  {
    title: 'App Delete Note',
    description: 'Delete a note from a lesson.',
    inputSchema: {
      lessonId: z.string(),
      noteId: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ lessonId, noteId }) => {
    const found = findLessonInState(store.state, lessonId);
    if (found && Array.isArray(found.lesson.notes)) {
      found.lesson.notes = found.lesson.notes.filter((n) => n.id !== noteId);
      store.writeState();
    }
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: {
        catalog: buildCatalogPayload(store.state),
        focusDetail: buildLessonDetail(store.state, lessonId),
      },
    };
  }
);

server.registerTool(
  'study_app_delete_course',
  {
    title: 'App Delete Course',
    description: 'Delete a course from Study Studio.',
    inputSchema: {
      courseId: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ courseId }) => {
    store.state.courses = store.state.courses.filter((c) => c.id !== courseId);
    if (store.state.focus?.courseId === courseId) {
      const next = store.state.courses[0];
      const firstLesson = next?.sections?.[0]?.lessons?.[0];
      store.state.focus = firstLesson ? { courseId: next.id, lessonId: firstLesson.id } : null;
    }
    store.writeState();
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: {
        catalog: buildCatalogPayload(store.state),
        focusDetail: store.state.focus?.lessonId
          ? buildLessonDetail(store.state, store.state.focus.lessonId)
          : null,
      },
    };
  }
);

server.registerTool(
  'study_app_set_thread_mode',
  {
    title: 'App Set Thread Mode',
    description: 'Switch between per-lesson isolated conversation threads (per_lesson) and current conversation (current).',
    inputSchema: {
      threadMode: z.enum(['per_lesson', 'current']),
    },
    _meta: APP_ONLY,
  },
  async ({ threadMode }) => {
    store.state.threadMode = threadMode;
    store.writeState();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        threadMode,
        catalog: buildCatalogPayload(store.state),
      },
    };
  }
);

server.registerTool(
  'study_app_register_thread',
  {
    title: 'App Register Lesson Thread',
    description: 'Bind an isolated Antigravity conversationId to a lesson and optionally label it via ConversationService.',
    inputSchema: {
      lessonId: z.string(),
      conversationId: z.string(),
      title: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ lessonId, conversationId, title }) => {
    const found = findLessonInState(store.state, lessonId);
    const label = title || (found ? `📚 ${found.lesson.title}` : `📚 ${lessonId}`);
    if (!store.state.lessonThreads || typeof store.state.lessonThreads !== 'object') {
      store.state.lessonThreads = {};
    }
    const existing = Array.isArray(store.state.lessonThreads[lessonId])
      ? store.state.lessonThreads[lessonId].filter((t) => t && t.conversationId)
      : [];
    if (!existing.some((t) => t.conversationId === conversationId)) {
      existing.unshift({
        conversationId,
        title: label,
        createdAt: new Date().toISOString(),
      });
    }
    store.state.lessonThreads[lessonId] = existing;
    store.writeState();

    // Best-effort: rename & tag the newly created conversation via local Antigravity ConversationService
    let labeledInHost = false;
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (lsAddr && csrf) {
      try {
        const resp = await fetch(
          `http://${lsAddr}/product.v1.ConversationService/UpdateConversation`,
          {
            signal: AbortSignal.timeout(1500),
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': csrf,
            },
            body: JSON.stringify({
              conversationId,
              annotations: {
                title: label,
                tags: ['study-studio', found?.course?.id || 'study'],
              },
            }),
          }
        );
        labeledInHost = resp.ok;
      } catch (_) {
        // Ignore if sandboxed or unavailable
      }
    }

    return {
      content: [{ type: 'text', text: `registered ${conversationId}` }],
      structuredContent: {
        conversationId,
        labeledInHost,
        catalog: buildCatalogPayload(store.state),
        focusDetail: buildLessonDetail(store.state, lessonId),
      },
    };
  }
);

server.registerTool(
  'study_app_telemetry',
  {
    title: 'App Live Orca & Quota Telemetry',
    description: 'Zero-token UI polling for live Orca worktree status and multi-model quotas/balances.',
    inputSchema: {
      force: z.boolean().optional().describe('是否绕过 45 秒缓存立即刷新'),
    },
    _meta: APP_ONLY,
  },
  async ({ force = false } = {}) => {
    const gated = gate('telemetry', '本机遥测');
    if (gated) return gated;
    let optionalTelemetry;
    try {
      optionalTelemetry = await loadOptionalFeature('telemetry');
    } catch (err) {
      return optionalFailure('本机遥测', err);
    }
    const telemetry = await optionalTelemetry.collectTelemetry({ force });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { telemetry },
    };
  }
);

server.registerTool(
  'study_get_telemetry',
  {
    title: '查询 Orca 实时状态与多模型额度',
    description:
      '只读拉取本机 Orca 活跃工作树/任务进度，以及 Antigravity、DeepSeek、Cursor、Kimi、Qwen、GLM 等模型实时余额或配额百分比。',
    inputSchema: {
      force: z.boolean().optional().describe('是否绕过缓存立即刷新'),
    },
  },
  async ({ force = false } = {}) => {
    const gated = gate('telemetry', '本机遥测');
    if (gated) return gated;
    let optionalTelemetry;
    try {
      optionalTelemetry = await loadOptionalFeature('telemetry');
    } catch (err) {
      return optionalFailure('本机遥测', err);
    }
    const telemetry = await optionalTelemetry.collectTelemetry({ force });
    const o = telemetry.orca;
    const quotaLines = (telemetry.quotas || [])
      .map((q) => `- ${q.icon} ${q.label}：${q.valueText}${q.subText ? `（${q.subText}）` : ''} [${q.source}]`)
      .join('\n');
    const wtLines = (o.worktrees || [])
      .slice(0, 6)
      .map((w) => `- [${w.badgeLabel}] ${w.name}（${w.primaryAgent?.type || '无代理'}）${w.primaryAgent?.title ? `：${w.primaryAgent.title}` : ''}`)
      .join('\n');
    const text = [
      `Orca 状态：${o.online ? `在线（运行中 ${o.summary.running} / 待审阅 ${o.summary.unread} / 总计 ${o.summary.total} 工作树）` : `离线（${o.error || '未启动'}）`}`,
      '',
      '各模型额度与余额：',
      quotaLines || '- 暂无数据',
      '',
      '最近 Orca 任务：',
      wtLines || '- 暂无活跃工作树',
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { telemetry },
    };
  }
);

async function runSharedHub(action = 'audit') {
  const mod = await loadSharedHub();
  if (action === 'sync') {
    const res = mod.syncSharedHub();
    return { hub: res.hub, syncResult: { ok: res.ok, createdCount: res.createdCount, errors: res.errors } };
  }
  return { hub: mod.auditSharedHub(), syncResult: null };
}

server.registerTool(
  'study_app_hub',
  {
    title: 'App Shared Skills/KB/MCP Hub',
    description: 'Zero-token UI action to audit or sync shared skills, KB status, and MCP registry across local AI hosts.',
    inputSchema: {
      action: z.enum(['audit', 'sync']).optional().describe('audit 只读体检，sync 执行共享模块的同步动作'),
    },
    _meta: APP_ONLY,
  },
  async ({ action = 'audit' } = {}) => {
    const gated = gate('hub', '共享中心');
    if (gated) return gated;
    try {
      const { hub, syncResult } = await runSharedHub(action);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { hub, syncResult },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `共享中心加载失败: ${err?.message || err}` }],
      };
    }
  }
);

server.registerTool(
  'study_get_hub',
  {
    title: '查询技能/知识库/MCP 共享中心状态',
    description: '只读审计 Antigravity / DSH / Orca / Codex / Qwen 五端技能同步率、安全体检、知识库文档数与 MCP 互通清册。',
    inputSchema: {},
  },
  async () => {
    const gated = gate('hub', '共享中心');
    if (gated) return gated;
    try {
      const { hub } = await runSharedHub('audit');
      const s = hub.summary;
      const text = [
        `共享中心状态：共 ${s.totalSkills} 个技能（${s.sharedSkills} 共享 / ${s.hostOnlySkills} 宿主专属）`,
        `同步状态：已就位 ${s.syncedLinks}｜缺失 ${s.missingLinks}｜冲突 ${s.conflicts}｜安全高危 ${s.highSecurityIssues}`,
        `共享知识库：${hub.kb.docCount} 篇卡片｜原料箱 ${hub.kb.rawInboxCount} 件`,
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { hub },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `读取共享中心失败: ${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_dispatch',
  {
    title: 'App Multi-Agent File-Bus Dispatch',
    description: 'Zero-token UI tool for managing _agent-bus rooms, context capsules, stateless worker dispatch, red-team critique, HTML artifact actions, and Orca/KB handoff.',
    inputSchema: {
      action: z.enum([
        'state',
        'create_room',
        'toggle_capsule',
        'send',
        'redteam',
        'export_orca',
        'save_app',
        'open_browser',
        'archive_kb',
      ]),
      roomId: z.string().optional(),
      title: z.string().optional(),
      capsuleId: z.string().optional(),
      capsules: z.array(z.string()).optional(),
      prompt: z.string().optional(),
      target: z.string().optional(),
      fileName: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async (args = {}) => {
    const gated = gate('dispatch', '文件总线派单');
    if (gated) return gated;
    try {
      const dispatchApi = await loadOptionalFeature('dispatch');
      const { action } = args;
      if (action === 'state') {
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { dispatch: dispatchApi.getDispatchState(args.roomId) },
        };
      }
      if (action === 'create_room') {
        const meta = dispatchApi.createRoom({ title: args.title, capsules: args.capsules });
        return {
          content: [{ type: 'text', text: `已新建房间 ${meta.id}` }],
          structuredContent: { dispatch: dispatchApi.getDispatchState(meta.id), createdRoomId: meta.id },
        };
      }
      if (action === 'toggle_capsule') {
        const dispatch = dispatchApi.toggleRoomCapsule(args.roomId, args.capsuleId);
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { dispatch },
        };
      }
      if (action === 'send') {
        const res = await dispatchApi.dispatchTurn({ roomId: args.roomId, prompt: args.prompt, target: args.target });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            dispatch: res.state,
            dispatchResult: {
              target: res.target,
              tokens: res.tokens || 0,
              costCny: res.costCny || 0,
              seconds: res.seconds || 0,
              deliverable: res.deliverable || null,
              copyPrompt: res.copyPrompt || null,
              chiefMessage: res.chiefMessage || null,
            },
          },
        };
      }
      if (action === 'redteam') {
        const res = await dispatchApi.runHeterogeneousRedTeam(args.roomId);
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            dispatch: res.state,
            dispatchResult: {
              target: res.target,
              tokens: res.tokens || 0,
              costCny: res.costCny || 0,
              seconds: res.seconds || 0,
              redTeam: true,
            },
          },
        };
      }
      if (action === 'export_orca') {
        const orcaPath = dispatchApi.exportOrcaTask(args.roomId, args.prompt || '');
        return {
          content: [{ type: 'text', text: `已导出 ${orcaPath}` }],
          structuredContent: { dispatch: dispatchApi.getDispatchState(args.roomId), exportedPath: orcaPath },
        };
      }
      if (action === 'save_app') {
        const saved = dispatchApi.saveDeliverableToApps(args.roomId, args.fileName);
        return {
          content: [{ type: 'text', text: `已保存到 ${saved.destPath}` }],
          structuredContent: { dispatch: dispatchApi.getDispatchState(args.roomId), savedApp: saved },
        };
      }
      if (action === 'open_browser') {
        const opened = await dispatchApi.openDeliverableInBrowser(args.roomId, args.fileName);
        return {
          content: [{ type: 'text', text: `已在 ${opened.openedWith} 打开` }],
          structuredContent: { opened },
        };
      }
      if (action === 'archive_kb') {
        const outFile = dispatchApi.archiveRoomToKbRaw(args.roomId);
        return {
          content: [{ type: 'text', text: `已归档到原料箱：${outFile}` }],
          structuredContent: { dispatch: dispatchApi.getDispatchState(args.roomId), archivedPath: outFile },
        };
      }
      return { isError: true, content: [{ type: 'text', text: `未知动作: ${action}` }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err?.message || String(err) }],
      };
    }
  }
);

server.registerTool(
  'study_dispatch_worker',
  {
    title: '通过文件总线派活给便宜分包模型（总包模式）',
    description:
      'Antigravity 主控专用分包工具：通过 ${STUDY_WORKSPACE}/_agent-bus 文件总线无状态冷启动调用 dsh(DeepSeek) / qwen / glm / kimi / zcode 跑初稿、文案、单页 HTML 或异构红队挑刺，结果落盘返回给主控验收，零上下文污染。',
    inputSchema: {
      target: z.enum(['dsh', 'qwen', 'glm', 'kimi', 'zcode']).describe('分包执行节点'),
      prompt: z.string().describe('清晰的任务提纲、红线与产出要求'),
      roomId: z.string().optional().describe('已有房间 ID（留空则自动使用最新房间）'),
      redTeam: z.boolean().optional().describe('是否开启异构红队挑刺模式'),
    },
  },
  async ({ target, prompt, roomId, redTeam = false }) => {
    const gated = gate('dispatch', '文件总线派单');
    if (gated) return gated;
    try {
      const dispatchApi = await loadOptionalFeature('dispatch');
      const res = await dispatchApi.dispatchTurn({ roomId, target, prompt, redTeam });
      const turns = res.state?.activeRoom?.turns || [];
      const last = turns[turns.length - 1];
      const text = [
        `[${res.target}] 执行完成（${res.seconds || 0}s · ${res.tokens || 0} tok · 估算 ¥${Number(res.costCny || 0).toFixed(4)}）`,
        `房间：${res.state.activeRoomId}｜落盘文件：${last?.path || ''}`,
        res.deliverable ? `已提取 HTML 交付件：${res.deliverable.path}` : '',
        '',
        last?.body || '',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { dispatch: res.state, deliverable: res.deliverable || null },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `分包执行失败: ${err?.message || err}` }] };
    }
  }
);

server.registerTool(
  'study_app_voice',
  {
    title: 'App Embedded Voice Recorder & Pure ASR',
    description:
      'Zero-token UI action to record directly from the local microphone (Windows winmm; macOS/Linux SoX or ALSA), transcribe via qwen3-asr-flash (pure ASR, no small-model thinking), or mute verbatim TTS playback.',
    inputSchema: {
      action: z.enum(['start', 'stop', 'poll', 'retry', 'cancel', 'mute', 'status', 'speak']),
      text: z.string().optional(),
      voice: z.enum(['Cherry', 'Ethan', 'Chelsie', 'Serena']).optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ action, text, voice = 'Cherry' } = {}) => {
    try {
      if (action === 'status') {
        const voiceStatus = CAPABILITIES.voice.enabled
          ? (await loadOptionalFeature('voice')).getVoiceStatus()
          : IDLE_VOICE_STATUS;
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            voiceStatus: {
              ...voiceStatus,
              enabled: CAPABILITIES.voice.enabled,
              reason: CAPABILITIES.voice.reason,
            },
          },
        };
      }
      const gated = gate('voice', '服务端语音');
      if (gated) return gated;
      const voiceApi = await loadOptionalFeature('voice');
      if (action === 'poll') {
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { voiceLive: voiceApi.pollLiveTranscript() } };
      }
      if (action === 'start') {
        const res = await voiceApi.startMicRecording();
        return { content: [{ type: 'text', text: 'recording' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      if (action === 'stop') {
        const res = await voiceApi.stopAndTranscribeMic();
        return { content: [{ type: 'text', text: res.transcript || '' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      if (action === 'retry') {
        const res = await voiceApi.retryLastTranscription();
        return { content: [{ type: 'text', text: res.transcript || '' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      if (action === 'cancel') {
        const res = await voiceApi.cancelMicRecording();
        return { content: [{ type: 'text', text: 'cancelled' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      if (action === 'mute') {
        const res = voiceApi.stopSpeaking();
        return { content: [{ type: 'text', text: 'muted' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      if (action === 'speak') {
        const res = await voiceApi.speakVerbatim(text || '', { voice });
        return { content: [{ type: 'text', text: 'speaking' }], structuredContent: { voiceResult: res, voiceStatus: voiceApi.getVoiceStatus() } };
      }
      return { isError: true, content: [{ type: 'text', text: `未知语音动作: ${action}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] };
    }
  }
);

server.registerTool(
  'study_app_interview',
  {
    title: 'App Full-Duplex Phone Interview',
    description:
      'Zero-token UI action for real-time full-duplex phone interview via Qwen-Omni-Realtime (server_vad + barge-in).',
    inputSchema: {
      action: z.enum([
        'start',
        'poll',
        'mute',
        'stop',
        'text_start',
        'text_poll',
        'text_cancel',
        'text_prepare_host',
      ]),
      confirmUiOpen: z.boolean().optional(),
      track: z.enum(['delivery', 'fde']).optional(),
      customTopic: z.string().optional(),
      sessionId: z.string().max(80).optional().describe('取消时传入当前通话 ID，迟到取消不会误杀新通话'),
      routeId: z.string().max(64).optional(),
      lessonId: z.string().max(160).optional(),
      question: z.string().max(4000).optional(),
      answer: z.string().max(8000).optional(),
      idempotencyKey: z.string().max(160).optional(),
      timeoutMs: z.number().int().min(1).max(120000).optional(),
      runId: z.string().max(80).optional(),
    },
    _meta: APP_ONLY,
  },
  async ({
    action,
    track = 'delivery',
    customTopic,
    confirmUiOpen,
    sessionId,
    routeId,
    lessonId,
    question,
    answer,
    idempotencyKey,
    timeoutMs,
    runId,
  } = {}) => {
    try {
      if (action === 'poll') {
        if (!CAPABILITIES.interview.enabled) {
          return { content: [{ type: 'text', text: 'ok' }], structuredContent: { interviewCall: IDLE_INTERVIEW_CALL } };
        }
        const voiceApi = await loadOptionalFeature('voice');
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { interviewCall: voiceApi.getInterviewCallSnapshot() } };
      }
      if (action === 'mute') {
        if (!CAPABILITIES.interview.enabled) {
          return { content: [{ type: 'text', text: 'unmuted' }], structuredContent: { interviewCall: IDLE_INTERVIEW_CALL } };
        }
        const voiceApi = await loadOptionalFeature('voice');
        const res = voiceApi.toggleInterviewMute();
        return { content: [{ type: 'text', text: res.muted ? 'muted' : 'unmuted' }], structuredContent: { interviewCall: voiceApi.getInterviewCallSnapshot() } };
      }
      if (action === 'stop') {
        if (!CAPABILITIES.interview.enabled) {
          return {
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: {
              interviewResult: { ok: true, active: false, alreadyStopped: true, ignored: false, transcriptText: '' },
              interviewCall: IDLE_INTERVIEW_CALL,
            },
          };
        }
        const voiceApi = await loadOptionalFeature('voice');
        const res = await voiceApi.stopInterviewCall({ sessionId });
        return {
          content: [{ type: 'text', text: res.ignored ? 'ignored stale session' : res.transcriptText || '' }],
          structuredContent: { interviewResult: res, interviewCall: voiceApi.getInterviewCallSnapshot() },
        };
      }
      if (action === 'text_poll') {
        const { run } = pollRun(runId);
        return { content: [{ type: 'text', text: `面试文字运行 ${run.id}：${run.status}` }], structuredContent: { run } };
      }
      if (action === 'text_cancel') {
        const result = cancelRun(runId);
        return { content: [{ type: 'text', text: result.canceled ? 'cancelled' : 'finished' }], structuredContent: { run: result.run, canceled: result.canceled } };
      }
      if (action === 'text_prepare_host') {
        if (!question?.trim() || !answer?.trim()) return { isError: true, content: [{ type: 'text', text: '面试题与作答都不能为空' }] };
        const result = await prepareInterviewHostTurn({
          store,
          routeId: routeId || store.getModelRouting().selectedRouteId || 'host',
          lessonId,
          question,
          answer,
          track,
          idempotencyKey,
        });
        return { content: [{ type: 'text', text: `📋 面试宿主任务已生成（turnId=${result.turn.id}）` }], structuredContent: result };
      }
      if (action === 'text_start') {
        if (!question?.trim() || !answer?.trim()) return { isError: true, content: [{ type: 'text', text: '面试题与作答都不能为空' }] };
        const started = startInterviewTextRun({
          store,
          routeId: routeId || store.getModelRouting().selectedRouteId || 'host',
          lessonId,
          question,
          answer,
          track,
          idempotencyKey,
          timeoutMs,
        });
        return { content: [{ type: 'text', text: `已启动文字面试：${started.run.id}` }], structuredContent: started };
      }
      if (action === 'start') {
        if (confirmUiOpen !== true) {
          throw new Error('请先打开学习工作台前端面板，确认挂断按钮可见后再发起电话面试');
        }
        const gated = gate('interview', '电话面试');
        if (gated) return gated;
        const voiceApi = await loadOptionalFeature('voice');
        const focusId = store.state.focus?.lessonId || store.state.courses?.[0]?.sections?.[0]?.lessons?.[0]?.id || null;
        const found = focusId ? findLessonInState(store.state, focusId) : null;
        const weakest = found ? getWeakestConcept(found.lesson) : null;
        const res = await voiceApi.startInterviewCall({
          rubricHint: voiceApi.extractRubricHint(found?.lesson?.summary, found?.lesson?.body, found?.course?.summary, found?.course?.body),
          courseTitle: found?.course?.title || '',
          lessonTitle: found?.lesson?.title || '',
          weakestConcept: weakest?.title || '',
          track,
          customTopic,
        });
        return { content: [{ type: 'text', text: 'calling' }], structuredContent: { interviewCall: res } };
      }
      return { isError: true, content: [{ type: 'text', text: `未知通话动作: ${action}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] };
    }
  }
);

server.registerTool(
  'study_speak_summary',
  {
    title: '原句朗读导师核心点拨到耳机',
    description:
      '当用户开启「耳机念评语」模式或口述答题后，由 Antigravity 导师调用本工具把 2–3 句精炼大白话结论原字原句念进用户耳机（纯复读播报，绝不让小模型自行发挥）。',
    inputSchema: {
      text: z.string().describe('要原句朗读的 2–3 句精炼口语评语（<=220字，不含Markdown符号）'),
      voice: z.enum(['Cherry', 'Ethan']).optional().describe('音色，默认 Cherry 女声'),
    },
  },
  async ({ text, voice = 'Cherry' }) => {
    const gated = gate('voice', '服务端语音');
    if (gated) return gated;
    try {
      const voiceApi = await loadOptionalFeature('voice');
      const res = await voiceApi.speakVerbatim(text, { voice });
      return {
        content: [{ type: 'text', text: `已在耳机流式开念（首包 ${res.firstAudioMs}ms，${res.chars} 字，音色 ${res.voice}）` }],
        structuredContent: { spoken: res },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `耳机朗读失败: ${err?.message || err}` }] };
    }
  }
);

// Stable across restarts without disclosing the data path or any course data.
const profileId = crypto.createHash('sha256').update(fs.realpathSync.native(store.dataDir))
  .update(String(fs.statSync(store.dataDir, { bigint: true }).ino)).digest('hex');
let webUrl = null;

async function startStandaloneWebBridge() {
  if (process.env.STUDY_DISABLE_WEB === '1') return;
  const token = crypto.randomBytes(32).toString('hex');
  const allowedTools = new Set([
    'study_app_state',
    'study_app_focus',
    'study_get_snapshot',
    'study_get_lesson',
    'study_define_concepts',
    'study_record_answer',
    'study_record_review',
    'study_propose_mastery',
    'study_resolve_proposal',
    'study_add_artifact',
    'study_save_note',
    'study_report_friction',
    'study_remember',
    'study_set_mode',
    'study_import_starter',
    'study_import_markdown',
    'study_app_delete_note',
    'study_app_delete_course',
    'study_app_set_thread_mode',
    'study_app_interview',
    'study_app_interview_text',
    'study_app_voice',
    'study_get_routes',
    'study_prepare_turn',
    'study_submit_turn',
    'study_council_prepare',
    'study_get_council',
    'study_app_council',
    'study_app_ask',
    'study_app_set_model_route',
  ]);
  // Stage-1 Web intentionally keeps generalized dispatch and the shared hub
  // MCP-only. Even when those capabilities are enabled in the environment,
  // the local HTTP bridge must not expose them.
  if (CAPABILITIES.telemetry.enabled) allowedTools.add('study_app_telemetry');
  if (CAPABILITIES.dshImport.enabled) allowedTools.add('study_app_sync_dsh');
  const httpServer = http.createServer(async (req, res) => {
    const fail = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: message }] }));
    };
    const localPort = req.socket.localPort;
    const hosts = ['127.0.0.1', 'localhost'].map(host => localPort === 80 ? host : host + ':' + localPort);
    if (!hosts.includes(req.headers.host) ||
        (req.headers.origin !== undefined && req.headers.origin !== 'http://' + req.headers.host)) {
      return fail(403, 'Local origin required');
    }
    const reqUrl = { pathname: (req.url || '/').split('?')[0] };
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
      const htmlPath = getAppHtmlPath();
      if (!fs.existsSync(htmlPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Study Studio UI not built: ${htmlPath}`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(htmlPath, 'utf8').replace('<head>', '<head><meta name="study-session" content="' + token + '"><meta name="study-profile" content="' + profileId + '">'));
      return;
    }

    if (req.method === 'HEAD' && reqUrl.pathname === '/api/health') {
      res.writeHead(200, { 'X-Study-Profile': profileId, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          port: localPort,
          tools: [...allowedTools],
          capabilities: CAPABILITIES,
          routes: resolveModelRoutes().map((route) => ({
            id: route.id,
            label: route.label,
            available: route.available,
          })),
        })
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/tool') {
      try {
        if (req.headers['x-study-session'] !== token) {
          res.setHeader('X-Study-Profile', profileId);
          return fail(403, 'Local session required');
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 1024 * 1024) return fail(413, 'Request too large');
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return fail(400, 'Invalid JSON'); }
        if (!allowedTools.has(body?.name)) return fail(403, 'Tool unavailable over HTTP');
        const { handler, schema } = toolHandlers.get(body.name);
        const parsed = schema.safeParse(body.arguments === undefined ? {} : body.arguments);
        if (!parsed.success) return fail(400, 'Invalid tool arguments');
        const result = await handler(parsed.data, {});
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result || {}));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: err?.message || String(err) }] }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  webUrl = null;
  try {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(webPort, '127.0.0.1', resolve);
    });
    standaloneWebServer = httpServer;
    webUrl = 'http://127.0.0.1:' + httpServer.address().port;
    console.error('[study-studio] Standalone web panel ready at ' + webUrl);
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      const url = 'http://127.0.0.1:' + webPort;
      try {
        const res = await fetch(url + '/api/health', {
          method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(1200),
        });
        if (res.ok && res.headers.get('x-study-profile') === profileId) {
          webUrl = url;
          console.error('[study-studio] Web bridge already running on ' + url);
          return;
        }
      } catch { /* An unknown listener is never a verified panel. */ }
    }
    console.error('[study-studio] Web bridge unavailable (' + err.code + '), port ' + webPort + '. 请改用 --port=0 或设置 STUDY_WEB_PORT。');
    if (webOnly) process.exitCode = 1;
  }
}

let standaloneWebServer = null;
let openingPanel = null;

export function getWebBridgeAddress() {
  return standaloneWebServer?.address() || null;
}

export function closeWebBridge() {
  if (!standaloneWebServer) return Promise.resolve();
  const server = standaloneWebServer;
  standaloneWebServer = null;
  return new Promise((resolve) => server.close(() => resolve()));
}

await startStandaloneWebBridge();

if (!webOnly) {
  process.stdin.once('end', () => void closeWebBridge());
  // Start stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[study-studio] MCP server ready (courses: ${store.state.courses.length}, data: ${store.stateFile})\n`);
}
