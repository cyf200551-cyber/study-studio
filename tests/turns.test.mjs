import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StudyStore } from '../server/store.mjs';

function makeStore(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-turns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = { ...process.env };
  process.env.STUDY_DSH_STATE = path.join(dir, 'missing.json');
  Object.assign(process.env, extraEnv);
  const store = new StudyStore({ dataDir: dir });
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });
  return { store, dir };
}

test('prepareTurn persists a route-stamped packet and same key reuses it', (t) => {
  const { store, dir } = makeStore(t, { DEEPSEEK_API_KEY: 'fixture' });
  store.setModelRoute('dsh');
  const first = store.prepareTurn({ prompt: '解释缓存命中率', idempotencyKey: 'prep-1' });
  assert.equal(first.deduplicated, false);
  assert.equal(first.turn.routeId, 'dsh');
  assert.equal(first.turn.status, 'prepared');
  assert.match(first.turn.prompt, /解释缓存命中率/);

  const replay = store.prepareTurn({ prompt: '解释缓存命中率', idempotencyKey: 'prep-1' });
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.turn.id, first.turn.id);
  assert.throws(
    () => store.prepareTurn({ prompt: '换一个任务', idempotencyKey: 'prep-1' }),
    /幂等键/
  );

  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'study-state.json'), 'utf8'));
  assert.equal(raw.modelRouting.selectedRouteId, 'dsh');
  assert.equal(raw.turns[first.turn.id].status, 'prepared');
});

test('submitTurn is idempotent across reload and rejects conflicting overwrite', (t) => {
  const { store, dir } = makeStore(t, { DEEPSEEK_API_KEY: 'fixture' });
  const prepared = store.prepareTurn({ prompt: '讲清 BKT', idempotencyKey: 'prep-2' });
  const submitted = store.submitTurn({
    turnId: prepared.turn.id,
    idempotencyKey: 'submit-2',
    result: { text: 'BKT 用概率追踪掌握度', score: 8, verdict: '清楚' },
  });
  assert.equal(submitted.deduplicated, false);
  assert.equal(submitted.turn.status, 'submitted');
  assert.equal(submitted.turn.outcome, 'completed');
  assert.equal(submitted.turn.result.score, 8);

  const replay = store.submitTurn({
    turnId: prepared.turn.id,
    idempotencyKey: 'submit-2',
    result: { text: 'BKT 用概率追踪掌握度', score: 8, verdict: '清楚' },
  });
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.turn.submittedAt, submitted.turn.submittedAt);

  assert.throws(
    () =>
      store.submitTurn({
        turnId: prepared.turn.id,
        idempotencyKey: 'submit-2b',
        result: { text: '不同答案', score: 2 },
      }),
    /已提交/
  );

  // Simulate a process restart by re-reading the same directory.
  const restarted = new StudyStore({ dataDir: dir });
  const afterRestart = restarted.submitTurn({
    turnId: prepared.turn.id,
    idempotencyKey: 'submit-2',
    result: { text: 'BKT 用概率追踪掌握度', score: 8, verdict: '清楚' },
  });
  assert.equal(afterRestart.deduplicated, true);
  assert.equal(afterRestart.turn.id, prepared.turn.id);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'study-state.json'), 'utf8')).turns).length, 1);
});

test('prepareTurn refuses unavailable and unknown routes without writing a turn', (t) => {
  const { store } = makeStore(t);
  assert.throws(() => store.prepareTurn({ prompt: 'x', routeId: 'kimi' }), /未配置凭据/);
  assert.throws(() => store.prepareTurn({ prompt: 'x', routeId: 'nope' }), /未知模型路由/);
  assert.equal(Object.keys(store.state.turns).length, 0);
});

test('four-wolf council prepares four role turns, synthesizes after four submits, and survives restart', (t) => {
  const { store, dir } = makeStore(t, { DEEPSEEK_API_KEY: 'fixture', GLM_API_KEY: 'fixture' });
  const prepared = store.prepareCouncil({
    question: '为什么缓存能提速？',
    answer: '因为缓存比数据库快，所以一定更快。',
    idempotencyKey: 'council-1',
  });
  const council = prepared.council;
  assert.equal(council.roles.length, 4);
  assert.equal(council.turns.length, 4);
  assert.equal(new Set(council.roles.map((role) => role.name)).size, 4);
  assert.match(council.turns[0].prompt, /断因狼/);
  assert.ok(council.routeSummary.length >= 2);

  const replay = store.prepareCouncil({
    question: '为什么缓存能提速？',
    answer: '因为缓存比数据库快，所以一定更快。',
    idempotencyKey: 'council-1',
  });
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.council.id, council.id);

  let final = null;
  for (const [index, role] of council.roles.entries()) {
    const result = store.submitTurn({
      turnId: role.turnId,
      idempotencyKey: `wolf-${index}`,
      result: {
        text: JSON.stringify({
          verdict: `结论-${index}`,
          strengths: ['结论清楚'],
          gaps: index < 2 ? ['缺少边界条件'] : ['成本未算'],
          nextStep: '补一个最小反例',
          score: 6 + index,
        }),
        score: 6 + index,
      },
    });
    final = result.council || final;
  }
  assert.equal(final.status, 'complete');
  assert.equal(final.synthesis.reviewed, 4);
  assert.equal(final.synthesis.total, 4);
  assert.equal(final.synthesis.avgScore, 7.5);
  assert.match(final.synthesis.verdict, /基本过关/);
  assert.ok(final.synthesis.gaps.includes('缺少边界条件'));
  assert.ok(final.synthesis.consensus.includes('结论清楚'));

  const restarted = new StudyStore({ dataDir: dir });
  const afterRestart = restarted.getCouncilPayload(council.id);
  assert.equal(afterRestart.status, 'complete');
  assert.equal(afterRestart.synthesis.avgScore, 7.5);
  assert.equal(Object.keys(restarted.state.councils).length, 1);
});
