/**
 * Antigravity Study Studio — Persistence, DSH Sync, 10-Week Ledger & Course Importer
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { withStateLock } from './state-lock.mjs';
import { resolveDataDir } from './data-dir.mjs';
import {
  recomputeCourseStatuses,
  normalizeReviewCard,
  localDateKey,
} from './engine.mjs';
import { resolveModelRoutes, publicRoute } from './model-routes.mjs';
import {
  normalizeTurnState,
  prepareTurnInState,
  submitTurnInState,
  prepareCouncilInState,
  getCouncil as getCouncilFromState,
  buildCouncilPayload,
  buildCouncilSummary,
  latestCouncil,
} from './turns.mjs';

export const DEFAULT_DSH_STATE = path.join(
  os.homedir(),
  '.dsh',
  'lookatstudy-plugin',
  'state.json'
);

export const DEFAULT_LEDGER_PATH = null;

/**
 * The 10-week ledger is optional. Only an explicit STUDY_LEDGER_PATH or an
 * explicit STUDY_WORKSPACE may point at it; unresolved template values must
 * never be treated as a literal directory name.
 */
export function resolveLedgerPath(explicit, env = process.env) {
  const candidate = String(explicit || env?.STUDY_LEDGER_PATH || '').trim();
  if (candidate) {
    if (candidate.includes('${') || candidate.includes('}')) return null;
    return path.resolve(candidate);
  }
  const workspace = String(env?.STUDY_WORKSPACE || '').trim();
  if (!workspace || workspace.includes('${') || workspace.includes('}')) return null;
  return path.join(path.resolve(workspace), 'course-progress.json');
}

function slugify(str) {
  return (
    String(str || 'course')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'course-' + Date.now().toString(36)
  );
}

function emptyState() {
  return {
    version: 3,
    courses: [],
    mode: 'guide', // guide | direct | practice | simple
    focus: null, // { courseId, lessonId }
    memoryGlobal: '',
    memoryPatterns: {},
    frictionGlobal: [],
    artifacts: {}, // { [lessonId]: Artifact[] }
    proposals: {}, // { [lessonId]: Proposal }
    lessonThreads: {}, // { [lessonId]: Array<{ conversationId, title, createdAt }> }
    threadMode: 'per_lesson', // per_lesson | current
    xp: { total: 0, todayKey: localDateKey(), todayXp: 0 },
    streak: { currentStreak: 0, longestStreak: 0, lastActiveDate: null, freezeCount: 2 },
    profile: {},
    // Explicit model routing + persistent host turn/council ledger.
    modelRouting: { selectedRouteId: 'host', updatedAt: null },
    turns: {},
    turnOrder: [],
    councils: {},
    councilOrder: [],
    dshSyncedAt: null,
    updatedAt: new Date().toISOString(),
  };
}

function normalizeImportedState(raw) {
  if (!Array.isArray(raw?.courses) || raw.version > 3) {
    throw new Error('学习档案格式不兼容，已停止写入。请检查备份或升级工作台。');
  }
  const base = emptyState();
  base.updatedAt = raw.updatedAt || base.updatedAt;
  base.dshSyncedAt = raw.dshSyncedAt || null;
  base.courses = Array.isArray(raw.courses) ? raw.courses : [];
  base.mode = raw.mode || 'guide';
  base.focus = raw.focus || null;
  base.memoryGlobal = raw.memoryGlobal || '';
  base.memoryPatterns = raw.memoryPatterns && typeof raw.memoryPatterns === 'object' ? raw.memoryPatterns : {};
  base.frictionGlobal = Array.isArray(raw.frictionGlobal) ? raw.frictionGlobal : [];
  base.artifacts = raw.artifacts && typeof raw.artifacts === 'object' ? raw.artifacts : {};
  base.proposals = raw.proposals && typeof raw.proposals === 'object' ? raw.proposals : {};
  base.lessonThreads =
    raw.lessonThreads && typeof raw.lessonThreads === 'object' ? raw.lessonThreads : {};
  base.threadMode = raw.threadMode === 'current' ? 'current' : 'per_lesson';
  base.modelRouting =
    raw.modelRouting && typeof raw.modelRouting === 'object'
      ? raw.modelRouting
      : base.modelRouting;
  base.turns = raw.turns && typeof raw.turns === 'object' ? raw.turns : {};
  base.turnOrder = Array.isArray(raw.turnOrder) ? raw.turnOrder : [];
  base.councils = raw.councils && typeof raw.councils === 'object' ? raw.councils : {};
  base.councilOrder = Array.isArray(raw.councilOrder) ? raw.councilOrder : [];
  if (raw.xp) base.xp = { ...base.xp, ...raw.xp };
  if (raw.streak) base.streak = { ...base.streak, ...raw.streak };
  if (raw.profile) base.profile = raw.profile;

  for (const c of base.courses) {
    for (const sec of c.sections || []) {
      for (const l of sec.lessons || []) {
        if (!Array.isArray(l.notes)) l.notes = [];
        if (!Array.isArray(l.friction)) l.friction = [];
        if (!Array.isArray(l.concepts)) l.concepts = [];
        if (!l.conceptMastery || typeof l.conceptMastery !== 'object') l.conceptMastery = {};
        if (!l.fsrs && (l.sm2 || l.dueAt)) {
          l.fsrs = normalizeReviewCard(l);
        }
      }
    }
    recomputeCourseStatuses(c);
  }

  // Ensure sensible default focus with both courseId and lessonId (prefer ai-10 if present)
  const existingFocus = base.focus?.lessonId ? findLessonInState(base, base.focus.lessonId) : null;
  if (existingFocus) {
    base.focus = { courseId: existingFocus.course.id, lessonId: existingFocus.lesson.id };
  } else {
    const preferred = base.courses.find((c) => c.id === 'ai-10') || base.courses[0];
    if (preferred) {
      const firstActive =
        findFirstMatchingLesson(preferred, (l) => l.status === 'in_progress') ||
        findFirstMatchingLesson(preferred, (l) => l.status === 'available') ||
        findFirstMatchingLesson(preferred, () => true);
      if (firstActive) {
        base.focus = { courseId: preferred.id, lessonId: firstActive.id };
      }
    }
  }
  normalizeTurnState(base);
  return { ...raw, ...base };
}

function findFirstMatchingLesson(course, predicate) {
  for (const sec of course.sections || []) {
    for (const l of sec.lessons || []) {
      if (predicate(l)) return l;
    }
  }
  return null;
}

export function findLessonInState(state, lessonId) {
  if (!lessonId) return null;
  for (const c of state.courses || []) {
    for (const sec of c.sections || []) {
      for (const l of sec.lessons || []) {
        if (l.id === lessonId) {
          return { course: c, section: sec, lesson: l };
        }
      }
    }
  }
  return null;
}

export class StudyStore {
  constructor(options = {}) {
    this.dataDir = resolveDataDir(options.dataDir);
    this.stateFile = path.join(this.dataDir, 'study-state.json');
    this.dshStatePath = options.dshStatePath || process.env.STUDY_DSH_STATE || DEFAULT_DSH_STATE;
    this.ledgerPath = resolveLedgerPath(options.ledgerPath);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.state = this.loadOrInit();
  }

  /* ---------------- Explicit model routing ---------------- */

  getModelRouting(routes = resolveModelRoutes()) {
    const selectedRouteId = this.state.modelRouting?.selectedRouteId || 'host';
    const safeRoutes = routes.map((route) => publicRoute(route));
    const selectedRoute = safeRoutes.find((route) => route.id === selectedRouteId) || null;
    return {
      selectedRouteId,
      selectedRoute,
      routes: safeRoutes,
      updatedAt: this.state.modelRouting?.updatedAt || null,
    };
  }

  setModelRoute(routeId) {
    const routes = resolveModelRoutes();
    const route = routes.find((item) => item.id === routeId);
    if (!route) throw new Error(`未知模型路由：${routeId}`);
    if (!route.available) {
      throw new Error(
        `模型路由「${route.label}」未配置凭据${
          route.unavailableReason ? `（${route.unavailableReason}）` : ''
        }`
      );
    }
    this.state.modelRouting = {
      selectedRouteId: route.id,
      updatedAt: new Date().toISOString(),
    };
    this.writeState();
    return { route: publicRoute(route), routing: this.getModelRouting(routes) };
  }

  /* ---------------- Persistent host turns & four-wolf council ---------------- */

  prepareTurn(input = {}) {
    const routes = resolveModelRoutes();
    const result = prepareTurnInState(this.state, input, routes);
    if (!result.deduplicated) this.writeState();
    return { ...result, routing: this.getModelRouting(routes) };
  }

  submitTurn(input = {}) {
    const result = submitTurnInState(this.state, input);
    if (!result.deduplicated) this.writeState();
    return result;
  }

  prepareCouncil(input = {}) {
    const routes = resolveModelRoutes();
    const result = prepareCouncilInState(this.state, input, routes);
    if (!result.deduplicated) this.writeState();
    return { ...result, routing: this.getModelRouting(routes) };
  }

  getCouncilPayload(councilId) {
    const council = getCouncilFromState(this.state, councilId);
    return buildCouncilPayload(this.state, council);
  }

  getLatestCouncilSummary() {
    return buildCouncilSummary(this.state);
  }

  // Atomic replacements may have equal or older mtimes across clients.
  readState() {
    return normalizeImportedState(JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
  }

  loadOrInit() {
    if (fs.existsSync(this.stateFile)) {
      return this.readState();
    }
    let initial = emptyState();
    if ((process.env.STUDY_DSH_STATE || process.env.STUDY_ENABLE_DSH_IMPORT === '1') && fs.existsSync(this.dshStatePath)) {
      try {
        initial = normalizeImportedState(JSON.parse(fs.readFileSync(this.dshStatePath, 'utf8')));
        initial.dshSyncedAt = new Date().toISOString();
      } catch (error) {
        process.stderr.write('[study-studio] Failed initial DSH import: ' + error.message + '\n');
      }
    }
    const temporary = this.stateFile + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify(initial, null, 2), { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(temporary, this.stateFile); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { fs.rmSync(temporary, { force: true }); }
    return this.loadOrInit();
  }

  withWriteTransaction(operation) {
    return withStateLock(this.dataDir, async () => {
      this.state = this.readState();
      try { return await operation(); }
      catch (error) {
        this.state = this.readState();
        throw error;
      }
    });
  }

  writeState(st = this.state) {
    st.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.stateFile + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  /**
   * Smart non-destructive sync from DSH state.json (read-only on DSH).
   * Keeps higher mastery/progress & merges notes/artifacts.
   */
  syncFromDsh() {
    if (!fs.existsSync(this.dshStatePath)) {
      return { ok: false, message: `未找到 DSH 状态文件：${this.dshStatePath}` };
    }
    const dshRaw = JSON.parse(fs.readFileSync(this.dshStatePath, 'utf8'));
    const incoming = normalizeImportedState(dshRaw);

    let addedCourses = 0;
    let updatedLessons = 0;

    for (const incCourse of incoming.courses) {
      const existing = this.state.courses.find((c) => c.id === incCourse.id);
      if (!existing) {
        this.state.courses.push(incCourse);
        addedCourses += 1;
        continue;
      }
      // Merge per-lesson progress without losing Antigravity work
      for (const incSec of incCourse.sections || []) {
        const exSec = (existing.sections || []).find((s) => s.title === incSec.title);
        if (!exSec) {
          existing.sections.push(incSec);
          continue;
        }
        for (const incL of incSec.lessons || []) {
          const exL = (exSec.lessons || []).find((l) => l.id === incL.id);
          if (!exL) {
            exSec.lessons.push(incL);
            updatedLessons += 1;
            continue;
          }
          // Merge body if missing
          if (!exL.body && incL.body) exL.body = incL.body;
          // Merge concepts if empty
          if ((!exL.concepts || exL.concepts.length === 0) && incL.concepts?.length) {
            exL.concepts = incL.concepts;
            exL.conceptMastery = { ...incL.conceptMastery, ...exL.conceptMastery };
            updatedLessons += 1;
          }
          // Keep higher mastery & attempts
          if ((incL.attempts || 0) > (exL.attempts || 0)) {
            exL.attempts = incL.attempts;
            exL.correctCount = Math.max(exL.correctCount || 0, incL.correctCount || 0);
            if ((incL.mastery || 0) > (exL.mastery || 0)) {
              exL.mastery = incL.mastery;
              exL.conceptMastery = { ...exL.conceptMastery, ...incL.conceptMastery };
            }
            updatedLessons += 1;
          }
          if (incL.completedAt && !exL.completedAt) {
            exL.completedAt = incL.completedAt;
            exL.status = 'mastered';
            updatedLessons += 1;
          }
          // Merge notes by id
          const noteIds = new Set((exL.notes || []).map((n) => n.id));
          for (const n of incL.notes || []) {
            if (!noteIds.has(n.id)) {
              exL.notes.push(n);
              updatedLessons += 1;
            }
          }
        }
      }
      recomputeCourseStatuses(existing);
    }

    // Merge artifacts by id
    for (const [lid, arr] of Object.entries(incoming.artifacts || {})) {
      if (!this.state.artifacts[lid]) {
        this.state.artifacts[lid] = arr;
      } else {
        const ids = new Set(this.state.artifacts[lid].map((a) => a.id));
        for (const a of arr) {
          if (!ids.has(a.id)) this.state.artifacts[lid].push(a);
        }
      }
    }

    // Merge memories if empty locally
    if (!this.state.memoryGlobal && incoming.memoryGlobal) {
      this.state.memoryGlobal = incoming.memoryGlobal;
    }
    for (const [k, v] of Object.entries(incoming.memoryPatterns || {})) {
      if (!this.state.memoryPatterns[k] && v) this.state.memoryPatterns[k] = v;
    }

    // Keep max XP & streak
    if ((incoming.xp?.total || 0) > (this.state.xp?.total || 0)) {
      this.state.xp.total = incoming.xp.total;
    }
    if ((incoming.streak?.longestStreak || 0) > (this.state.streak?.longestStreak || 0)) {
      this.state.streak.longestStreak = incoming.streak.longestStreak;
    }

    this.state.dshSyncedAt = new Date().toISOString();
    this.writeState();
    return {
      ok: true,
      addedCourses,
      updatedLessons,
      dshSyncedAt: this.state.dshSyncedAt,
      message: `同步完成：新增 ${addedCourses} 门课，合并 ${updatedLessons} 处课时更新`,
    };
  }

  /**
   * Read the optional 10-week practical ledger. Returns null when no ledger
   * path was explicitly configured or the file is absent.
   */
  readLedger() {
    if (!this.ledgerPath || !fs.existsSync(this.ledgerPath)) {
      return null;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8'));
      let total = 0;
      let done = 0;
      let blocked = 0;
      const weeks = (raw.weeks || []).map((w) => {
        const items = (w.items || []).map((it, idx) => {
          const title = it.k || it.title || `Item ${idx + 1}`;
          const status =
            it.s || (it.done === true ? 'done' : it.done === false ? 'pending' : 'pending');
          total += 1;
          if (status === 'done') done += 1;
          if (status === 'blocked') blocked += 1;
          return {
            index: idx,
            id: it.id || `${w.w}-${idx}`,
            title,
            status,
            note: it.note || it.why || '',
          };
        });
        return {
          w: w.w,
          name: w.name,
          status: w.status,
          note: w.note || '',
          items,
        };
      });
      return {
        path: this.ledgerPath,
        updated: raw.updated || '',
        goal: raw.goal || '',
        stats: {
          total,
          done,
          blocked,
          pending: total - done - blocked,
          pct: total ? Math.round((done / total) * 100) : 0,
        },
        weeks,
      };
    } catch (e) {
      process.stderr.write(`[study-studio] Failed to read ledger: ${e.message}\n`);
      return null;
    }
  }

  /**
   * Update an item status in course-progress.json
   */
  updateLedgerItem(weekCode, itemIndex, newStatus, note) {
    if (!this.ledgerPath) {
      return {
        ok: false,
        available: false,
        message: '学习台账未配置：请显式设置 STUDY_LEDGER_PATH 或 STUDY_WORKSPACE。',
      };
    }
    if (!fs.existsSync(this.ledgerPath)) {
      return { ok: false, available: false, message: `台账文件不存在：${this.ledgerPath}` };
    }
    const raw = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8'));
    const week = (raw.weeks || []).find(
      (w) => String(w.w).toLowerCase() === String(weekCode).toLowerCase()
    );
    if (!week || !week.items || !week.items[itemIndex]) {
      return { ok: false, message: `未找到 ${weekCode} 第 ${itemIndex} 项` };
    }
    const it = week.items[itemIndex];
    if ('s' in it || !('done' in it)) {
      it.s = newStatus;
    } else {
      it.done = newStatus === 'done';
      if (newStatus === 'blocked') it.s = 'blocked';
    }
    if (note !== undefined && note !== null && note !== '') {
      it.note = note;
    }

    // Recompute week status
    const statuses = week.items.map((x) =>
      x.s || (x.done === true ? 'done' : 'pending')
    );
    if (statuses.every((s) => s === 'done')) {
      week.status = 'done';
    } else if (statuses.some((s) => s === 'done' || s === 'doing')) {
      week.status = 'doing';
    } else {
      week.status = 'todo';
    }

    raw.updated = localDateKey();
    const tmp = this.ledgerPath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
    fs.renameSync(tmp, this.ledgerPath);
    return {
      ok: true,
      available: true,
      week: week.w,
      itemTitle: it.k || it.title,
      status: newStatus,
      ledger: this.readLedger(),
    };
  }

  /**
   * Import a single Markdown string as a course (split by ## headings).
   */
  importStarterCourse() {
    const existing = this.state.courses.find(course => course.source === 'builtin-starter-v1');
    if (existing) return existing;
    return this.importMarkdown({
      courseId: 'study-starter',
      title: '思考与表达入门',
      markdown: [
        '# 从判断到表达',
        '## 用反例检验观点',
        '有人说所有鸟都会飞。企鹅为什么能推翻这个观点？请指出前提与结论，再换一个数学例子。',
        '## 写出可验收的要求',
        '把“页面要快”改写为可以验证的要求。说明测量环境、指标和通过条件。',
        '## 向新人解释概念',
        '向第一次上网的人解释缓存。先用生活例子，再指出这个类比在哪里失效。',
      ].join('\n'),
    }, 'builtin-starter-v1');
  }

  importMarkdown({ title, markdown, courseId }, source = 'markdown') {
    const id = courseId ? slugify(courseId) : slugify(title);
    const uniqueId = this.state.courses.some((c) => c.id === id)
      ? `${id}-${crypto.randomBytes(2).toString('hex')}`
      : id;

    const lines = String(markdown || '').split(/\r?\n/);
    const sections = [];
    let currentSec = { title: '核心章节', lessons: [] };
    let currentLessonTitle = null;
    let buf = [];

    const flushLesson = () => {
      if (!currentLessonTitle && buf.join('').trim() === '') return;
      const body = buf.join('\n').trim();
      if (!body && !currentLessonTitle) return;
      const sIdx = sections.length;
      const lIdx = currentSec.lessons.length;
      currentSec.lessons.push({
        id: `${uniqueId}:${sIdx}:${lIdx}`,
        title: currentLessonTitle || `${title} · 第 ${lIdx + 1} 课`,
        anchor: slugify(currentLessonTitle || `lesson-${lIdx + 1}`),
        kind: 'study',
        body,
        status: 'locked',
        concepts: [],
        conceptMastery: {},
        mastery: null,
        attempts: 0,
        correctCount: 0,
        lastAnsweredAt: null,
        completedAt: null,
        fsrs: null,
        dueAt: null,
        friction: [],
        memory: null,
        notes: [],
        summary: null,
      });
      buf = [];
    };

    for (const line of lines) {
      if (/^#\s+/.test(line) && !/^##/.test(line)) {
        flushLesson();
        if (currentSec.lessons.length > 0) {
          sections.push(currentSec);
        }
        currentSec = { title: line.replace(/^#\s+/, '').trim(), lessons: [] };
        currentLessonTitle = null;
      } else if (/^##\s+/.test(line) && !/^###/.test(line)) {
        flushLesson();
        currentLessonTitle = line.replace(/^##\s+/, '').trim();
      } else {
        buf.push(line);
      }
    }
    flushLesson();
    if (currentSec.lessons.length > 0) sections.push(currentSec);

    if (sections.length === 0) {
      sections.push({
        title: '核心内容',
        lessons: [
          {
            id: `${uniqueId}:0:0`,
            title: title || '第 1 课',
            anchor: 'lesson-1',
            kind: 'study',
            body: String(markdown || '').trim(),
            status: 'available',
            concepts: [],
            conceptMastery: {},
            mastery: null,
            attempts: 0,
            correctCount: 0,
            lastAnsweredAt: null,
            completedAt: null,
            fsrs: null,
            dueAt: null,
            friction: [],
            memory: null,
            notes: [],
            summary: null,
          },
        ],
      });
    }

    // Add chapter exam per section
    sections.forEach((sec, sIdx) => {
      sec.lessons.push({
        id: `${uniqueId}:${sIdx}:${sec.lessons.length}`,
        title: `${sec.title} · 章节测验`,
        anchor: `exam-${sIdx}`,
        kind: 'exam',
        body: `本节为「${sec.title}」的综合通关测验，优先检验本章节最弱知识组件。`,
        status: 'available',
        concepts: [],
        conceptMastery: {},
        mastery: null,
        attempts: 0,
        correctCount: 0,
        lastAnsweredAt: null,
        completedAt: null,
        fsrs: null,
        dueAt: null,
        friction: [],
        memory: null,
        notes: [],
        summary: null,
      });
    });

    const course = {
      id: uniqueId,
      title: title || '未命名课程',
      source,
      sourceRef: 'manual',
      createdAt: new Date().toISOString(),
      languageTarget: 'zh',
      sections,
    };
    recomputeCourseStatuses(course);
    this.state.courses.push(course);
    this.state.focus = { courseId: course.id, lessonId: course.sections[0].lessons[0].id };
    this.writeState();
    return course;
  }

  /**
   * Import a local folder of Markdown files into a structured course.
   */
  importFolder({ title, folderPath, courseId }) {
    if (!folderPath || !fs.existsSync(folderPath)) {
      throw new Error(`文件夹不存在：${folderPath}`);
    }
    const stat = fs.statSync(folderPath);
    if (!stat.isDirectory()) {
      throw new Error(`路径不是文件夹：${folderPath}`);
    }

    const mdFiles = [];
    const walk = (dir, relBase = '') => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
      );
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        if (e.isDirectory()) {
          walk(full, rel);
        } else if (/\.md$/i.test(e.name)) {
          mdFiles.push({ full, rel, name: e.name, group: relBase || '课程正文' });
        }
      }
    };
    walk(folderPath);

    if (mdFiles.length === 0) {
      throw new Error(`文件夹中未找到 Markdown (.md) 文件：${folderPath}`);
    }

    const courseTitle = title || path.basename(folderPath);
    const id = courseId ? slugify(courseId) : slugify(courseTitle);
    const uniqueId = this.state.courses.some((c) => c.id === id)
      ? `${id}-${crypto.randomBytes(2).toString('hex')}`
      : id;

    // Group by subdirectory or W-prefix if flat
    const groupMap = new Map();
    for (const f of mdFiles) {
      let group = f.group;
      if (group === '课程正文') {
        const m = f.name.match(/(s\d+|w\d+)/i);
        if (m) group = m[1].toUpperCase();
      }
      if (!groupMap.has(group)) groupMap.set(group, []);
      groupMap.get(group).push(f);
    }

    const sections = [];
    let sIdx = 0;
    for (const [groupName, files] of groupMap.entries()) {
      const lessons = files.map((f, lIdx) => {
        const body = fs.readFileSync(f.full, 'utf8');
        const h1 = body.match(/^#\s+(.+)$/m);
        const cleanFileTitle = f.name.replace(/\.md$/i, '');
        return {
          id: `${uniqueId}:${sIdx}:${lIdx}`,
          title: h1 ? h1[1].trim() : cleanFileTitle,
          anchor: slugify(cleanFileTitle),
          kind: 'study',
          body,
          status: 'locked',
          concepts: [],
          conceptMastery: {},
          mastery: null,
          attempts: 0,
          correctCount: 0,
          lastAnsweredAt: null,
          completedAt: null,
          fsrs: null,
          dueAt: null,
          friction: [],
          memory: null,
          notes: [],
          summary: null,
        };
      });
      lessons.push({
        id: `${uniqueId}:${sIdx}:${lessons.length}`,
        title: `${groupName} · 章节测验`,
        anchor: `exam-${sIdx}`,
        kind: 'exam',
        body: `本节为「${groupName}」的综合测验。`,
        status: 'available',
        concepts: [],
        conceptMastery: {},
        mastery: null,
        attempts: 0,
        correctCount: 0,
        lastAnsweredAt: null,
        completedAt: null,
        fsrs: null,
        dueAt: null,
        friction: [],
        memory: null,
        notes: [],
        summary: null,
      });
      sections.push({ title: groupName, lessons });
      sIdx += 1;
    }

    const course = {
      id: uniqueId,
      title: courseTitle,
      source: 'folder',
      sourceRef: folderPath,
      createdAt: new Date().toISOString(),
      languageTarget: 'zh',
      sections,
    };
    recomputeCourseStatuses(course);
    this.state.courses.push(course);
    this.state.focus = { courseId: course.id, lessonId: course.sections[0].lessons[0].id };
    this.writeState();
    return course;
  }
}
