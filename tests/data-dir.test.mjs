import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolveDataDir } from '../server/data-dir.mjs';
import { subprocessSkip } from './helpers/subprocess.mjs';

test('data directory follows command line, environment and platform precedence', () => {
  const home = os.tmpdir();
  assert.equal(resolveDataDir('explicit', { STUDY_DATA_DIR: 'env' }), path.resolve('explicit'));
  assert.equal(resolveDataDir(undefined, { STUDY_DATA_DIR: 'env' }), path.resolve('env'));
  assert.equal(resolveDataDir('', {}, 'darwin', home), path.join(home, 'Library', 'Application Support', 'Study Studio'));
  assert.equal(resolveDataDir('', { LOCALAPPDATA: home }, 'win32', home), path.join(home, 'Study Studio'));
  assert.equal(resolveDataDir('', { XDG_DATA_HOME: home }, 'linux', home), path.join(home, 'study-studio'));
  assert.equal(resolveDataDir('', {}, 'linux', home), path.join(home, '.local', 'share', 'study-studio'));
});

function runFileBacked(command, args, options = {}) {
  const outFile = path.join(os.tmpdir(), 'study-exec-' + process.pid + '-' + Date.now() + '.out');
  const errFile = outFile + '.err';
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  try {
    const result = spawnSync(command, args, {
      env: options.env,
      cwd: options.cwd,
      stdio: ['ignore', outFd, errFd],
    });
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    const stdout = fs.readFileSync(outFile, 'utf8');
    const stderr = fs.readFileSync(errFile, 'utf8');
    if (result.status !== 0) {
      const error = new Error(`Command failed: ${command} ${args.join(' ')}\n${stderr}`);
      error.status = result.status;
      error.stdout = stdout;
      error.stderr = stderr;
      throw error;
    }
    return stdout;
  } finally {
    try { fs.closeSync(outFd); } catch {}
    try { fs.closeSync(errFd); } catch {}
    fs.rmSync(outFile, { force: true });
    fs.rmSync(errFile, { force: true });
  }
}

test('migration preserves source bytes and refuses to overwrite a destination', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, 'new');
  const filename = 'study-state.json';
  const source = path.join(root, filename);
  const data = JSON.stringify({ courses: [], xp: { total: 37 } }, null, 2);
  fs.writeFileSync(source, data);
  const migrate = () => {
    try {
      return execFileSync(process.execPath, ['scripts/migrate-state.mjs', root], {
        env: { ...process.env, STUDY_DATA_DIR: destination }, stdio: 'pipe'
      });
    } catch (error) {
      if (error?.code !== 'EPERM') throw error;
      return runFileBacked(process.execPath, ['scripts/migrate-state.mjs', root], {
        env: { ...process.env, STUDY_DATA_DIR: destination },
      });
    }
  };
  migrate();
  assert.equal(fs.readFileSync(source, 'utf8'), data);
  fs.writeFileSync(source, '{"courses":[]}');
  assert.throws(migrate);
  assert.equal(fs.readFileSync(path.join(destination, filename), 'utf8'), data);
});
test('MCP import is visible after opening the standalone Web service', { skip: subprocessSkip, timeout: 15000 }, async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-shared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, STUDY_DATA_DIR: root, STUDY_DISABLE_WEB: '1',
    STUDY_DSH_STATE: path.join(root, 'absent'), STUDY_ENABLE_TELEMETRY: '0' };
  const client = new Client({ name: 'shared-directory-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['server/index.mjs'], env, stderr: 'ignore' }));
    const result = await client.callTool({ name: 'study_import_starter', arguments: {} });
    assert.equal(result.structuredContent.courseId, 'study-starter');
  } finally { await client.close(); }
  const web = spawn(process.execPath, ['server/index.mjs', '--web-only'], {
    env: { ...env, STUDY_DISABLE_WEB: '0', STUDY_WEB_PORT: '0' }, stdio: ['ignore','ignore','pipe']
  });
  const closed = once(web, 'close');
  try {
    let log = '';
    let url;
    for await (const part of web.stderr.iterator({ destroyOnReturn: false })) {
      log += part;
      url = log.match(/ready at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (url) break;
    }
    assert.ok(url, log);
    const html = await (await fetch(url)).text();
    const token = html.match(/name="study-session" content="([a-f0-9]+)"/)[1];
    const response = await fetch(url + '/api/tool', { method: 'POST',
      headers: { 'x-study-session': token }, body: JSON.stringify({ name: 'study_app_state' }) });
    const payload = await response.json();
    assert.ok(payload.structuredContent.catalog.courses.some(course => course.id === 'study-starter'));
  } finally { web.kill(); await closed; }
});
test('two live MCP servers retain concurrent course writes in the same directory', { skip: subprocessSkip, timeout: 20000 }, async t => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-concurrent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clients = [0, 1].map(i => new Client({ name: 'writer-' + i, version: '1' }));
  const env = { ...process.env, STUDY_DATA_DIR: root, STUDY_DISABLE_WEB: '1',
    STUDY_DSH_STATE: path.join(root, 'missing'), STUDY_ENABLE_TELEMETRY: '0' };
  try {
    await Promise.all(clients.map(client => client.connect(new StdioClientTransport({
      command: process.execPath, args: ['server/index.mjs'], env, stderr: 'ignore'
    }))));
    const titles = Array.from({ length: 24 }, (_, i) => 'lesson-' + i);
    await Promise.all(titles.map(async (title, i) => {
      const result = await clients[i % 2].callTool({
        name: 'study_import_markdown', arguments: { title, markdown: '## Exercise\nExample' }
      });
      assert.equal(result.structuredContent?.courseId, title);
    }));
    const state = JSON.parse(fs.readFileSync(path.join(root, 'study-state.json'), 'utf8'));
    assert.deepEqual(state.courses.map(course => course.id).sort(), titles.sort());
  } finally { await Promise.all(clients.map(client => client.close())); }
});
test('a writer can recover after the previous lock owner terminates', { timeout: 10000 }, async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { withStateLock } = await import('../server/state-lock.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'locked.marker');
  const code = `import fs from 'node:fs';
    import { withStateLock } from './server/state-lock.mjs';
    await withStateLock(process.argv[1], () => {
      fs.writeFileSync(process.argv[2], 'locked');
      return new Promise(() => {});
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, root, marker], {
    stdio: 'ignore'
  });
  const closed = once(child, 'close');
  try {
    for (let i = 0; i < 400 && !fs.existsSync(marker); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.readFileSync(marker, 'utf8'), 'locked');
  } finally { child.kill('SIGKILL'); await closed; }
  assert.equal(await withStateLock(root, () => 'recovered'), 'recovered');
});
test('unsupported archives fail closed and older fields survive writes', async t => {
  const { StudyStore } = await import('../server/store.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-archive-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'study-state.json');
  for (const bad of [{ courses: 'broken' }, { version: 99, courses: [] }]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => new StudyStore({ dataDir }), /档案格式/);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(bad));
  }
  const old = { courses: [], xp: { total: 37 }, extra: { preserved: true }, dshSyncedAt: '2025-01-01' };
  fs.writeFileSync(file, JSON.stringify(old));
  const store = new StudyStore({ dataDir });
  await store.withWriteTransaction(() => store.writeState());
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.xp.total, 37);
  assert.deepEqual(saved.extra, old.extra);
  assert.equal(saved.dshSyncedAt, old.dshSyncedAt);
  fs.unlinkSync(file);
  await assert.rejects(store.withWriteTransaction(() => store.writeState()), /ENOENT/);
  assert.equal(fs.existsSync(file), false);
});

test('duplicate Web verifies profile, reads replaced state and yields to surviving MCP on reopen',
  { skip: subprocessSkip, timeout: 30000 }, async t => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'study-reopen-'));
    const env = { ...process.env, STUDY_DATA_DIR: root, STUDY_DISABLE_WEB: '0',
      STUDY_DSH_STATE: path.join(root, 'missing'), STUDY_ENABLE_TELEMETRY: '0' };
    const web = spawn(process.execPath, ['server/index.mjs', '--web-only', '--port=0'],
      { env, stdio: ['ignore', 'ignore', 'pipe'] });
    const closed = once(web, 'close');
    const client = new Client({ name: 'reopen', version: '1' });
    t.after(async () => {
      web.kill();
      await closed;
      await client.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    let url;
    for await (const part of web.stderr.iterator({ destroyOnReturn: false })) {
      url = part.toString().match(/ready at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (url) break;
    }
    assert.ok(url);
    const port = Number(new URL(url).port);
    assert.equal((await (await fetch(url + '/api/health')).json()).port, port);
    const html = await (await fetch(url)).text();
    const token = html.match(/name="study-session" content="([a-f0-9]+)"/)[1];
    const post = name => fetch(url + '/api/tool', { method: 'POST',
      headers: { 'x-study-session': token }, body: JSON.stringify({ name }) });
    const args = ['server/index.mjs', '--port=' + port];
    const duplicate = dir => spawnSync(process.execPath, [...args, '--web-only', '--data_dir=' + dir],
      { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(duplicate(root).status, 0);
    assert.equal(duplicate(path.join(root, 'other')).status, 1);
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env, stderr: 'ignore' }));
    await client.callTool({ name: 'study_import_starter', arguments: {} });
    const file = path.join(root, 'study-state.json');
    fs.utimesSync(file, 1, 1);
    const result = await (await post('study_app_state')).json();
    assert.equal(result.structuredContent.catalog.courses[0].id, 'study-starter');
    web.kill();
    await closed;
    const reopened = await client.callTool({ name: 'study_open_studio', arguments: {} });
    assert.ok(reopened.content[0].text.includes(url));
    assert.equal((await post('study_app_state')).status, 403);
    assert.equal((await (await fetch(url + '/api/health')).json()).port, port);
  });
