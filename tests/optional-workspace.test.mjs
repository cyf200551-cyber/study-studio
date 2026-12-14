import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getDispatchState,
  createRoom,
  resolveWorkspaceRoot,
  getWorkspacePaths,
} from '../server/dispatch.mjs';
import { StudyStore, resolveLedgerPath } from '../server/store.mjs';
import {
  collectLocalRouterUsage,
  resolveTelemetryWorkspace,
  resolveTelemetryRunsDir,
} from '../server/telemetry.mjs';
import { resolveVoiceRunsDir } from '../server/voice-bridge.mjs';
import { loadSharedHub, resolveSharedHubModuleUrl } from '../server/shared-hub.mjs';
import { pathToFileURL } from 'node:url';

function restoreEnv(saved) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function captureEnv(keys) {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

test('runtime modules never use a literal STUDY_WORKSPACE path', () => {
  for (const file of [
    'server/dispatch.mjs',
    'server/store.mjs',
    'server/telemetry.mjs',
    'server/voice-bridge.mjs',
    'voice/voice-server.mjs',
  ]) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.ok(
      !source.includes('${STUDY_WORKSPACE}'),
      `${file} still contains an unresolved literal workspace path`
    );
  }
});

test('workspace is unavailable by default and creates no literal directory', () => {
  const saved = captureEnv(['STUDY_WORKSPACE', 'STUDY_ENABLE_DISPATCH']);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'study-no-workspace-'));
  const previousCwd = process.cwd();
  try {
    delete process.env.STUDY_WORKSPACE;
    delete process.env.STUDY_ENABLE_DISPATCH;
    process.chdir(sandbox);
    const state = getDispatchState();
    assert.equal(state.available, false);
    assert.equal(state.busRoot, null);
    assert.deepEqual(state.rooms, []);
    assert.match(state.reason, /STUDY_WORKSPACE/);
    assert.deepEqual(fs.readdirSync(sandbox), []);
    assert.equal(resolveWorkspaceRoot(), null);
    assert.equal(getWorkspacePaths(), null);
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(sandbox, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test('an explicitly configured workspace owns rooms and capsule reads', () => {
  const saved = captureEnv(['STUDY_WORKSPACE']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-workspace-'));
  try {
    process.env.STUDY_WORKSPACE = root;
    const first = getDispatchState();
    assert.equal(first.available, true);
    assert.equal(first.busRoot, path.join(root, '_agent-bus'));
    assert.equal(first.rooms.length, 1);
    assert.equal(first.activeRoom.id, '001-日常派单与小制作');
    assert.ok(fs.existsSync(path.join(root, '_agent-bus', 'rooms')));

    const meta = createRoom({ title: '隔离工作区派单' });
    assert.ok(meta.id.endsWith('隔离工作区派单'));
    const second = getDispatchState(meta.id);
    assert.equal(second.available, true);
    assert.equal(second.activeRoomId, meta.id);
    assert.equal(second.rooms.length, 2);
    assert.equal(resolveVoiceRunsDir(), path.join(root, 'runs'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test('unresolved template values are rejected as workspace paths', () => {
  const saved = captureEnv(['STUDY_WORKSPACE']);
  try {
    process.env.STUDY_WORKSPACE = '${STUDY_WORKSPACE}';
    assert.equal(resolveWorkspaceRoot(), null);
    assert.equal(getDispatchState().available, false);
    assert.equal(resolveLedgerPath(), null);
    assert.equal(resolveTelemetryWorkspace(), null);
    assert.equal(resolveTelemetryRunsDir(), null);
    assert.equal(resolveVoiceRunsDir(), null);
    assert.equal(resolveSharedHubModuleUrl(), null);
  } finally {
    restoreEnv(saved);
  }
});

test('shared hub loads only an explicit local module and rejects templates', async (t) => {
  const saved = captureEnv(['STUDY_SHARED_HUB_URL']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-shared-hub-'));
  const hubFile = path.join(root, 'hub.mjs');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    restoreEnv(saved);
  });
  fs.writeFileSync(
    hubFile,
    [
      'export function auditSharedHub() { return { summary: { totalSkills: 1 } }; }',
      'export function syncSharedHub() { return { ok: true, createdCount: 0, errors: [], hub: { summary: {} } }; }',
    ].join('\n')
  );

  assert.equal(resolveSharedHubModuleUrl({}), null);
  assert.equal(
    resolveSharedHubModuleUrl({ STUDY_SHARED_HUB_URL: '${STUDY_SHARED_HUB_URL}' }),
    null
  );
  assert.equal(
    resolveSharedHubModuleUrl({ STUDY_SHARED_HUB_URL: hubFile }),
    pathToFileURL(path.resolve(hubFile)).href
  );

  const mod = await loadSharedHub({ env: { STUDY_SHARED_HUB_URL: hubFile }, cacheBust: 'test' });
  assert.equal(mod.auditSharedHub().summary.totalSkills, 1);
  assert.equal(mod.syncSharedHub().ok, true);

  await assert.rejects(
    loadSharedHub({ env: { STUDY_SHARED_HUB_URL: 'http://127.0.0.1:9/hub.mjs' } }),
    /file:\/\/|本地绝对路径/
  );
});

test('ledger is optional and returns a readable unavailable result without config', (t) => {
  const saved = captureEnv(['STUDY_WORKSPACE', 'STUDY_LEDGER_PATH', 'STUDY_DSH_STATE']);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-ledger-off-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    restoreEnv(saved);
  });
  delete process.env.STUDY_WORKSPACE;
  delete process.env.STUDY_LEDGER_PATH;
  process.env.STUDY_DSH_STATE = path.join(dataDir, 'missing.json');

  const store = new StudyStore({ dataDir });
  assert.equal(store.ledgerPath, null);
  assert.equal(store.readLedger(), null);
  const result = store.updateLedgerItem('W1', 0, 'done');
  assert.equal(result.ok, false);
  assert.equal(result.available, false);
  assert.match(result.message, /STUDY_LEDGER_PATH|STUDY_WORKSPACE/);
});

test('ledger follows an explicit STUDY_LEDGER_PATH or STUDY_WORKSPACE', (t) => {
  const saved = captureEnv(['STUDY_WORKSPACE', 'STUDY_LEDGER_PATH', 'STUDY_DSH_STATE']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-ledger-on-'));
  const dataDir = path.join(root, 'data');
  const ledger = path.join(root, 'custom-ledger.json');
  const raw = {
    updated: '2026-01-01',
    goal: '完成 10 周实操',
    weeks: [
      {
        w: 'W1',
        name: '第一周',
        status: 'doing',
        items: [{ k: '搭好环境', s: 'pending' }],
      },
    ],
  };
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    restoreEnv(saved);
  });
  fs.writeFileSync(ledger, JSON.stringify(raw, null, 2));
  process.env.STUDY_DSH_STATE = path.join(root, 'missing.json');
  delete process.env.STUDY_WORKSPACE;
  process.env.STUDY_LEDGER_PATH = ledger;

  const explicit = new StudyStore({ dataDir });
  assert.equal(explicit.ledgerPath, path.resolve(ledger));
  const parsed = explicit.readLedger();
  assert.equal(parsed.goal, '完成 10 周实操');
  assert.equal(parsed.stats.total, 1);
  const updated = explicit.updateLedgerItem('W1', 0, 'done');
  assert.equal(updated.ok, true);
  assert.equal(updated.available, true);
  assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).weeks[0].items[0].s, 'done');

  const workspaceLedger = path.join(root, 'workspace', 'course-progress.json');
  fs.mkdirSync(path.dirname(workspaceLedger), { recursive: true });
  fs.writeFileSync(workspaceLedger, JSON.stringify(raw, null, 2));
  delete process.env.STUDY_LEDGER_PATH;
  process.env.STUDY_WORKSPACE = path.dirname(workspaceLedger);
  const fromWorkspace = new StudyStore({ dataDir: path.join(root, 'data2') });
  assert.equal(fromWorkspace.ledgerPath, path.resolve(workspaceLedger));
  assert.equal(fromWorkspace.readLedger().stats.total, 1);
});

test('telemetry reads runs only from an explicit workspace', (t) => {
  const saved = captureEnv(['STUDY_WORKSPACE']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-runs-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    restoreEnv(saved);
  });
  delete process.env.STUDY_WORKSPACE;
  assert.equal(resolveTelemetryRunsDir(), null);
  assert.deepEqual(
    { tokens: collectLocalRouterUsage().totalTodayTokens, calls: collectLocalRouterUsage().totalTodayCalls },
    { tokens: 0, calls: 0 }
  );

  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, 'bus-20260101-000000-qwen.json'),
    JSON.stringify({
      source: 'study-studio-bus',
      timestamp: new Date().toISOString(),
      results: [{ name: 'qwen-plus', model: 'qwen-plus', ok: true, tokens: 1200, seconds: 1 }],
    })
  );
  process.env.STUDY_WORKSPACE = root;
  const usage = collectLocalRouterUsage();
  assert.equal(usage.totalTodayTokens, 1200);
  assert.equal(usage.totalTodayCalls, 1);
  assert.equal(usage.byVendor.qwen.tokens, 1200);
  assert.equal(resolveTelemetryRunsDir(), path.join(root, 'runs'));
});

test('voice workspace dirs stay unavailable unless explicitly configured', async (t) => {
  const saved = captureEnv(['STUDY_WORKSPACE', 'STUDY_DATA_DIR']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-voice-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  process.env.STUDY_DATA_DIR = dataDir;
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    restoreEnv(saved);
  });

  delete process.env.STUDY_WORKSPACE;
  const voice = await import('../voice/voice-server.mjs');
  assert.equal(voice.resolveVoiceWorkspace(), null);
  assert.equal(voice.resolveVoiceWorkspaceDirs(), null);

  await new Promise((resolve, reject) => {
    voice.server.once('error', reject);
    voice.server.listen(0, '127.0.0.1', resolve);
  });
  const port = voice.server.address().port;
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.port, port);
    const offline = await fetch(`http://127.0.0.1:${port}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ history: [] }),
    });
    assert.equal(offline.status, 503);
    const offlineBody = await offline.json();
    assert.equal(offlineBody.available, false);
    assert.match(offlineBody.error, /STUDY_WORKSPACE/);

    process.env.STUDY_WORKSPACE = workspace;
    const online = await fetch(`http://127.0.0.1:${port}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        history: [{ role: 'user', content: '我口述一下缓存失效的原因' }],
      }),
    });
    assert.equal(online.status, 200);
    const onlineBody = await online.json();
    assert.equal(onlineBody.ok, true);
    assert.equal(path.dirname(onlineBody.file), path.join(workspace, '_agent-bus', 'rooms', 'voice-handoffs'));
    assert.ok(fs.existsSync(onlineBody.file));
  } finally {
    await new Promise((resolve) => voice.server.close(resolve));
  }
});
