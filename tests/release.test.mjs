import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { upsertCodexTomlText } from '../scripts/install-universal.mjs';
import { ensureMicDaemon, ensurePlayerDaemon } from '../server/voice-bridge.mjs';
import { collectTelemetry } from '../server/telemetry.mjs';
import { subprocessSkip } from './helpers/subprocess.mjs';

// The DSH Windows sandbox denies anonymous pipe creation for child processes.
// Keep the normal fast path first, then fall back to file-backed stdio so the
// same assertions still run in a confined local environment.
function execFileText(command, args, options = {}) {
  try {
    return execFileSync(command, args, options);
  } catch (error) {
    if (error?.code !== 'EPERM') throw error;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-exec-'));
    const outFile = path.join(dir, 'stdout.txt');
    const errFile = path.join(dir, 'stderr.txt');
    const outFd = fs.openSync(outFile, 'w');
    const errFd = fs.openSync(errFile, 'w');
    try {
      const result = spawnSync(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', outFd, errFd],
      });
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      const stdout = fs.readFileSync(outFile, 'utf8');
      const stderr = fs.readFileSync(errFile, 'utf8');
      if (result.status !== 0) {
        const failure = new Error(`Command failed: ${command} ${args.join(' ')}\n${stderr}`);
        failure.status = result.status;
        failure.stdout = stdout;
        failure.stderr = stderr;
        throw failure;
      }
      return stdout;
    } finally {
      try { fs.closeSync(outFd); } catch {}
      try { fs.closeSync(errFd); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

test('installer handles first install, both spellings, comments and adjacent tables', () => {
  for (const source of ['', ...['study-studio', 'study_studio'].map(name =>
    '[before]\nx = 1\n[mcp_servers.' + name + '] # keep\n# comment\ncommand = "old"\nargs = []\n[after]\ny = 2\n')]) {
    const result = upsertCodexTomlText(source);
    assert.equal(upsertCodexTomlText(result), result);
    assert.equal(result.match(/^command =/gm).length, 1);
    assert.equal(result.match(/^args =/gm).length, 1);
    if (source) for (const marker of ['[before]', '# keep', '# comment', '[after]', 'y = 2']) assert.ok(result.includes(marker));
  }
});

test('published UI and source contain no private paths or unresolved UI global', () => {
  for (const file of ['ui/src/app.js', 'ui/dist/app.html', 'server/voice-bridge.mjs', 'server/dispatch.mjs', 'voice/voice-server.mjs']) {
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /[a-z]:[\\/]+users[\\/]+[^\\/\s]+[\\/]|\/(?:home|Users)\/[^/\s]+\//i);
    if (file.startsWith('ui/')) assert.doesNotMatch(source, /\bSTUDY_WORKSPACE\b/);
  }
});

test('audio failure rejects without terminating the process', { skip: subprocessSkip }, async () => {
  const original = process.env.PATH;
  try {
    process.env.PATH = '';
    for (const start of [ensureMicDaemon, ensurePlayerDaemon]) await assert.rejects(start(), /Windows|ENOENT/);
  } finally { process.env.PATH = original; }
});

test('telemetry requires explicit opt-in', async () => {
  const previous = process.env.STUDY_ENABLE_TELEMETRY;
  delete process.env.STUDY_ENABLE_TELEMETRY;
  try { await assert.rejects(collectTelemetry(), /disabled/); }
  finally { if (previous !== undefined) process.env.STUDY_ENABLE_TELEMETRY = previous; }
});

test('web-only starts offline and enforces the local learning API contract', {timeout: 20000}, async t => {
  const dir = fs.mkdtempSync(path.resolve('.study-test-'));
  const guard = path.join(dir, 'guard.cjs');
  fs.writeFileSync(guard, `const cp = require('node:child_process');
    const fs = require('node:fs');
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (String(file).includes('.credentials.yaml')) process.exit(90);
      return read.call(this,file,...args);
    };
    cp.spawn = cp.execFile = global.fetch = () => process.exit(91);
    require('node:module').syncBuiltinESMExports();`);
  const logFile = path.join(dir, 'web.stderr.log');
  const logFd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, ['--require', guard, 'server/index.mjs', '--web-only', '--data_dir='+dir], {
    env: { ...process.env, STUDY_WEB_PORT: '0', STUDY_DISABLE_WEB: '0', STUDY_DSH_STATE: path.join(dir,'missing'), STUDY_ENABLE_TELEMETRY: '0' },
    stdio: ['ignore','ignore',logFd]
  });
  fs.closeSync(logFd);
  const closed = once(child,'close');
  t.after(async () => { child.kill(); await closed; fs.rmSync(dir,{recursive:true,force:true}); });
  let log = '';
  let port;
  for (let i = 0; i < 800; i += 1) {
    log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    port = log.match(/ready at http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(port, log);
  const url = 'http://127.0.0.1:'+port;
  const html = await (await fetch(url)).text();
  const token = html.match(/name="study-session" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  const post = (body, headers={}) => fetch(url+'/api/tool',{method:'POST',headers:{'x-study-session':token,...headers},body});
  const snapshot = JSON.stringify({name:'study_app_state'});
  assert.equal((await post(snapshot,{origin:'https://foreign.example'})).status,403);
  // Node fetch controls Host; use the native HTTP client to exercise the raw Host header.
  const { request } = await import('node:http');
  const status = await new Promise((resolve,reject) => {
    const req = request(url,{headers:{host:'foreign.example'}}, res => {res.resume(); resolve(res.statusCode);});
    req.on('error',reject); req.end();
  });
  assert.equal(status,403);
  assert.equal((await post(snapshot,{'x-study-session':''})).status,403);
  assert.equal((await post('{')).status,400);
  assert.equal((await post('x'.repeat(1024*1024+1))).status,413);
  assert.equal((await post(JSON.stringify({name:'study_app_dispatch'}))).status,403);
  assert.equal((await post(JSON.stringify({name:'study_set_mode',arguments:{mode:42}}))).status,400);
  const blind = await post(JSON.stringify({name:'study_app_interview', arguments:{action:'start'}}));
  const refused = await blind.json();
  assert.equal(refused.isError,true);
  assert.match(refused.content[0].text,/挂断按钮/);
  const importStarter = JSON.stringify({name:'study_import_starter', arguments:{}});
  const first = await (await post(importStarter)).json();
  assert.equal(first.structuredContent.courseId, 'study-starter');
  const persisted = () => JSON.parse(fs.readFileSync(path.join(dir,'study-state.json'),'utf8'));
  const before = persisted();
  assert.equal(before.courses[0].sections[0].lessons.filter(l => l.kind === 'study').length, 3);
  const again = await (await post(importStarter)).json();
  assert.equal(again.structuredContent.courseId, 'study-starter');
  assert.deepEqual(persisted(), before);
  const change = await post(JSON.stringify({name:'study_set_mode',arguments:{mode:'simple'}}),{origin:url});
  assert.equal((await change.json()).structuredContent.mode,'simple');
  assert.ok((await (await post(snapshot)).json()).structuredContent.catalog);
});

test('Codex installer updates a sandbox home atomically and leaves a repeat install unchanged', t => {
  const home = fs.mkdtempSync(path.resolve('.study-install-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const folder = path.join(home,'.codex');
  const file = path.join(folder,'config.toml');
  fs.mkdirSync(folder);
  const original = '[mcp_servers.study_studio]\ncommand = "old"\nargs = []\n[next]\nflag = true\n';
  fs.writeFileSync(file, original);
  const install = () => execFileText(process.execPath,['scripts/install-universal.mjs','--target=codex'],{
    env: {...process.env, HOME:home, USERPROFILE:home}
  });
  install();
  install();
  assert.equal(fs.readFileSync(file,'utf8'),upsertCodexTomlText(original));
  assert.equal(fs.readdirSync(folder).filter(name=>name.startsWith('config.toml.bak.')).length,1);
  assert.ok(!fs.readdirSync(folder).some(name=>name.includes('.tmp.')));
});

test('auto install previews detected clients and preserves unrelated config on repeat', t => {
  const home = fs.mkdtempSync(path.resolve('.study-auto-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...args) => execFileText(process.execPath,
    ['scripts/install-universal.mjs', '--target=auto', ...args],
    { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.match(run('--yes'), /--target=print/);
  const folder = path.join(home, '.cursor');
  fs.mkdirSync(folder);
  const file = path.join(folder, 'mcp.json');
  const original = '{"mcpServers":{"other":{"command":"other"}}}';
  fs.writeFileSync(file, original);
  assert.match(run('--dry-run'), /cursor/);
  run();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  run('--yes');
  run('--yes');
  const servers = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
  assert.equal(servers.other.command, 'other');
  assert.ok(servers['study-studio'].command);
  assert.equal(fs.readdirSync(folder).length, 2);
  assert.deepEqual(fs.readdirSync(home), ['.cursor']);
});