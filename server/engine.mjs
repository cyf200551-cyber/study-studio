/**
 * Antigravity Study Studio — Learning Engine
 *
 * Combines:
 * 1. BKT (Bayesian Knowledge Tracing) reverse-engineered from LookatStudy (MIT)
 *    for 100% numerical continuity with existing DSH mastery states.
 * 2. FSRS-5 inspired Spaced Repetition Scheduler (from open-source tutor-mcp / srs-mcp)
 *    with smooth migration from legacy SM-2 state.
 * 3. XP / Level / Streak / Gatekeeping progression engine.
 */

export const BKT_DEFAULTS = {
  pInit: 0.5,
  pTransit: 0.1,
  pSlip: 0.1,
  pGuess: 0.2,
};

export const UNLOCK_THRESHOLD = 0.5;
export const PROPOSAL_THRESHOLD = 0.85;
export const MASTER_THRESHOLD = 0.9;

export function clamp01(x) {
  return Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
}

/**
 * Bayesian Knowledge Tracing single-observation update.
 */
export function updateBktMastery(prev, correct, params = BKT_DEFAULTS) {
  const pL = clamp01(prev == null ? params.pInit : prev);
  const { pTransit, pSlip, pGuess } = params;
  const pObsGivenL = correct ? 1 - pSlip : pSlip;
  const pObsGivenNotL = correct ? pGuess : 1 - pGuess;
  const pObs = pObsGivenL * pL + pObsGivenNotL * (1 - pL);
  if (pObs === 0) return pL;
  const pLGivenObs = (pObsGivenL * pL) / pObs;
  const pLAfterTransit = pLGivenObs + pTransit * (1 - pLGivenObs);
  return clamp01(pLAfterTransit);
}

/**
 * Map mastery [0,1] to crown level (0-5).
 */
export function masteryToCrown(mastery) {
  if (mastery == null) return 0;
  if (mastery < 0.3) return 1;
  if (mastery < 0.5) return 2;
  if (mastery < 0.7) return 3;
  if (mastery < 0.9) return 4;
  return 5;
}

/**
 * Lesson mastery = weakest Knowledge Component (bottleneck principle),
 * falling back to lesson.mastery when no concepts are defined yet.
 */
export function computeLessonMastery(lesson) {
  const concepts = Array.isArray(lesson.concepts) ? lesson.concepts : [];
  if (concepts.length === 0) {
    return lesson.mastery == null ? null : clamp01(lesson.mastery);
  }
  const cm = lesson.conceptMastery || {};
  let minVal = Infinity;
  let hasAny = false;
  for (let i = 0; i < concepts.length; i++) {
    const v = cm[String(i)];
    if (typeof v === 'number' && Number.isFinite(v)) {
      hasAny = true;
      if (v < minVal) minVal = v;
    } else if (lesson.attempts > 0 || Object.keys(cm).length > 0) {
      // Untested concept defaults to pInit once lesson has started
      hasAny = true;
      if (BKT_DEFAULTS.pInit < minVal) minVal = BKT_DEFAULTS.pInit;
    }
  }
  if (!hasAny) return lesson.mastery == null ? null : clamp01(lesson.mastery);
  return clamp01(minVal);
}

/**
 * Find weakest KC index and info for targeted quizzing.
 */
export function getWeakestConcept(lesson) {
  const concepts = Array.isArray(lesson.concepts) ? lesson.concepts : [];
  if (concepts.length === 0) return null;
  const cm = lesson.conceptMastery || {};
  let worstIdx = 0;
  let worstVal = Infinity;
  for (let i = 0; i < concepts.length; i++) {
    const raw = cm[String(i)];
    const val = typeof raw === 'number' ? raw : BKT_DEFAULTS.pInit;
    if (val < worstVal) {
      worstVal = val;
      worstIdx = i;
    }
  }
  return {
    index: worstIdx,
    title: concepts[worstIdx].title,
    description: concepts[worstIdx].description || '',
    mastery: worstVal,
  };
}

/**
 * Resolve concept index by number, numeric string, or fuzzy title match.
 */
export function resolveConceptIndex(lesson, conceptRef) {
  const concepts = Array.isArray(lesson.concepts) ? lesson.concepts : [];
  if (concepts.length === 0 || conceptRef == null || conceptRef === '') return -1;
  if (typeof conceptRef === 'number' && Number.isInteger(conceptRef)) {
    return conceptRef >= 0 && conceptRef < concepts.length ? conceptRef : -1;
  }
  const s = String(conceptRef).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= 0 && n < concepts.length) return n;
  }
  const lower = s.toLowerCase();
  let idx = concepts.findIndex((c) => (c.title || '').toLowerCase() === lower);
  if (idx >= 0) return idx;
  idx = concepts.findIndex(
    (c) =>
      (c.title || '').toLowerCase().includes(lower) ||
      lower.includes((c.title || '').toLowerCase())
  );
  return idx;
}

/**
 * FSRS-5 inspired Spaced Repetition Scheduler
 * Rating: 1=again, 2=hard, 3=good, 4=easy
 */
const FSRS_INIT_S = { 1: 0.4, 2: 1.0, 3: 3.0, 4: 7.0 };
const FSRS_INIT_D = { 1: 7.2, 2: 6.0, 3: 5.0, 4: 3.6 };

export function normalizeReviewCard(lesson) {
  if (lesson.fsrs && typeof lesson.fsrs.stability === 'number') {
    return { ...lesson.fsrs };
  }
  if (lesson.sm2 && typeof lesson.sm2.intervalDays === 'number') {
    const ef = lesson.sm2.easeFactor || 2.5;
    const difficulty = Math.max(1, Math.min(10, 10 - (ef - 1.3) * 4.5));
    return {
      algorithm: 'fsrs',
      stability: Math.max(1, lesson.sm2.intervalDays || 1),
      difficulty: Number(difficulty.toFixed(2)),
      reps: lesson.sm2.repetitions || 1,
      lapses: 0,
      intervalDays: lesson.sm2.intervalDays || 1,
      lastReviewAt: lesson.lastAnsweredAt || lesson.completedAt || new Date().toISOString(),
      dueAt: lesson.dueAt || lesson.sm2.dueAt || null,
    };
  }
  return null;
}

export function computeRetrievability(card, now = new Date()) {
  if (!card || !card.stability || card.stability <= 0) return 0;
  const last = card.lastReviewAt ? new Date(card.lastReviewAt) : now;
  const elapsedDays = Math.max(0, (now.getTime() - last.getTime()) / 86400000);
  // FSRS forgetting curve: R(t, S) = (1 + t / (9 * S))^-1
  return Math.pow(1 + elapsedDays / (9 * card.stability), -1);
}

export function scheduleFsrs(prevCard, rating, now = new Date()) {
  const r = Math.max(1, Math.min(4, Number(rating) || 3));
  let stability;
  let difficulty;
  let reps;
  let lapses;

  if (!prevCard || !prevCard.reps) {
    stability = FSRS_INIT_S[r];
    difficulty = FSRS_INIT_D[r];
    reps = r === 1 ? 0 : 1;
    lapses = r === 1 ? 1 : 0;
  } else {
    const R = computeRetrievability(prevCard, now);
    const oldS = Math.max(0.4, prevCard.stability || 1);
    const oldD = Math.max(1, Math.min(10, prevCard.difficulty || 5));

    // Mean-reverting difficulty update
    const nextD = oldD - 0.65 * (r - 3);
    difficulty = Number(Math.max(1, Math.min(10, 0.9 * nextD + 0.1 * 5.0)).toFixed(2));

    if (r === 1) {
      // Lapse: sharp stability drop, review tomorrow
      stability = Number(Math.max(0.5, oldS * 0.35).toFixed(2));
      reps = 0;
      lapses = (prevCard.lapses || 0) + 1;
    } else {
      const hardFactor = r === 2 ? 0.72 : 1.0;
      const easyBonus = r === 4 ? 1.35 : 1.0;
      const recallGain =
        Math.exp(0.55) *
        (11 - difficulty) *
        Math.pow(oldS, -0.18) *
        (Math.exp(0.95 * (1 - R)) - 1);
      stability = Number(
        Math.max(oldS + 0.5, oldS * (1 + Math.max(0.25, recallGain * 0.22 * hardFactor * easyBonus))).toFixed(2)
      );
      reps = (prevCard.reps || 0) + 1;
      lapses = prevCard.lapses || 0;
    }
  }

  // Target retention = 0.9 => intervalDays ≈ stability
  const intervalDays =
    r === 1 ? 1 : Math.max(1, Math.min(180, Math.round(stability)));
  const dueAt = new Date(now.getTime() + intervalDays * 86400000).toISOString();

  return {
    algorithm: 'fsrs',
    stability,
    difficulty,
    reps,
    lapses,
    intervalDays,
    lastReviewAt: now.toISOString(),
    dueAt,
  };
}

/**
 * Local date key YYYY-MM-DD
 */
export function localDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function awardXp(state, amount, now = new Date()) {
  const today = localDateKey(now);
  if (!state.xp) state.xp = { total: 0, todayKey: today, todayXp: 0 };
  if (state.xp.todayKey !== today) {
    state.xp.todayKey = today;
    state.xp.todayXp = 0;
  }
  state.xp.total = (state.xp.total || 0) + amount;
  state.xp.todayXp = (state.xp.todayXp || 0) + amount;

  if (!state.streak) {
    state.streak = {
      currentStreak: 0,
      longestStreak: 0,
      lastActiveDate: null,
      freezeCount: 2,
    };
  }
  if (state.streak.lastActiveDate !== today) {
    if (state.streak.lastActiveDate) {
      const prev = new Date(state.streak.lastActiveDate + 'T00:00:00');
      const curr = new Date(today + 'T00:00:00');
      const diffDays = Math.round((curr - prev) / 86400000);
      if (diffDays === 1) {
        state.streak.currentStreak = (state.streak.currentStreak || 0) + 1;
      } else if (diffDays > 1) {
        state.streak.currentStreak = 1;
      }
    } else {
      state.streak.currentStreak = 1;
    }
    state.streak.lastActiveDate = today;
    state.streak.longestStreak = Math.max(
      state.streak.longestStreak || 0,
      state.streak.currentStreak
    );
  }
}

export function computeLevel(totalXp = 0) {
  // Smooth curve matching LookatStudy visual feel: Lv1 0, Lv2 150, Lv3 400, Lv4 750, Lv5 1200...
  let level = 1;
  let floor = 0;
  let step = 150;
  while (totalXp >= floor + step) {
    floor += step;
    level += 1;
    step += 100;
  }
  return {
    level,
    currentInLevel: totalXp - floor,
    nextLevelSpan: step,
    progress: Math.min(1, (totalXp - floor) / step),
  };
}

/**
 * Recompute unlock / mastered / in_progress statuses across a course
 * while never regressing already-unlocked lessons.
 */
export function recomputeCourseStatuses(course) {
  if (!course || !Array.isArray(course.sections)) return;
  let prevUnlockedNext = true; // First study lesson is always available
  for (const sec of course.sections) {
    for (const lesson of sec.lessons || []) {
      const isExam = lesson.kind === 'exam' || (lesson.title || '').includes('章节测验');
      const m = computeLessonMastery(lesson);
      if (m != null) lesson.mastery = m;

      if (isExam) {
        if (lesson.status !== 'mastered') {
          lesson.status = lesson.status === 'in_progress' ? 'in_progress' : 'available';
        }
        continue;
      }

      if (lesson.completedAt || (m != null && m >= MASTER_THRESHOLD)) {
        lesson.status = 'mastered';
        prevUnlockedNext = true;
      } else if ((lesson.attempts || 0) > 0 || (m != null && m > 0) || lesson.status === 'in_progress') {
        lesson.status = 'in_progress';
        prevUnlockedNext = m != null && m >= UNLOCK_THRESHOLD;
      } else if (prevUnlockedNext || lesson.status === 'available') {
        lesson.status = 'available';
        prevUnlockedNext = false;
      } else {
        lesson.status = 'locked';
        prevUnlockedNext = false;
      }
    }
  }
}

export function getCourseProgress(course) {
  let total = 0;
  let mastered = 0;
  let started = 0;
  let sumMastery = 0;
  for (const sec of course.sections || []) {
    for (const l of sec.lessons || []) {
      const isExam = l.kind === 'exam' || (l.title || '').includes('章节测验');
      if (isExam) continue;
      total += 1;
      if (l.status === 'mastered') {
        mastered += 1;
        sumMastery += 1;
      } else if (typeof l.mastery === 'number') {
        started += 1;
        sumMastery += l.mastery;
      }
    }
  }
  return {
    total,
    mastered,
    started,
    pct: total ? Math.round((sumMastery / total) * 100) : 0,
  };
}

export function collectDueReviews(state, now = new Date()) {
  const due = [];
  for (const course of state.courses || []) {
    for (const sec of course.sections || []) {
      for (const lesson of sec.lessons || []) {
        const card = normalizeReviewCard(lesson);
        const dueStr = lesson.dueAt || (card && card.dueAt);
        if (!dueStr) continue;
        const dueDate = new Date(dueStr);
        if (Number.isNaN(dueDate.getTime())) continue;
        const isDue = dueDate.getTime() <= now.getTime();
        const r = card ? computeRetrievability(card, now) : 0.8;
        due.push({
          courseId: course.id,
          courseTitle: course.title,
          sectionTitle: sec.title,
          lessonId: lesson.id,
          lessonTitle: lesson.title,
          mastery: lesson.mastery,
          dueAt: dueStr,
          isDue,
          overdueHours: Math.round((now.getTime() - dueDate.getTime()) / 3600000),
          retrievability: Number(r.toFixed(2)),
          intervalDays: card ? card.intervalDays : 1,
          reps: card ? card.reps : 0,
          summary: lesson.summary || '',
          concepts: (lesson.concepts || []).map((c, idx) => ({
            title: c.title,
            description: c.description,
            mastery: lesson.conceptMastery ? lesson.conceptMastery[String(idx)] : null,
          })),
        });
      }
    }
  }
  due.sort((a, b) => {
    if (a.isDue !== b.isDue) return a.isDue ? -1 : 1;
    return a.retrievability - b.retrievability;
  });
  return due;
}
