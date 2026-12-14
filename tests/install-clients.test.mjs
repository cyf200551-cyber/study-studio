import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  main,
  upsertCodexTomlText,
  parseJsonc,
  upsertJsonMcpText,
  windsurfMcpPath,
  vscodeUserMcpPath,
} from '../scripts/install-universal.mjs';

const entry = { command: 'node', args: ['/repo/server/index.mjs'] };

test('reinstall keeps explicit study directories and ports in JSON and TOML', () => {
  const flags = ['--data_dir=/original profile', '--port=21000'];
  const args = ['old.mjs', ...flags];
  const json = JSON.stringify({ mcpServers: { 'study-studio': { args } } });
  const result = upsertJsonMcpText(json, { entry });
  assert.deepEqual(JSON.parse(result.text).mcpServers['study-studio'].args, [...entry.args, ...flags]);
  assert.equal(upsertJsonMcpText(result.text, { entry }).changed, false);
  const toml = upsertCodexTomlText('[mcp_servers.study-studio]\nargs = ' + JSON.stringify(args));
  assert.deepEqual(JSON.parse(toml.match(/^args = (.*)$/m)[1]).slice(1), flags);
  assert.equal(upsertCodexTomlText(toml), toml);
});

test('invalid targets and ambiguous aliases do not partially install', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'study-target-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = target => main(['--home=' + home, '--target=' + target]);
  assert.equal(await run('codex,typo'), 1);
  assert.deepEqual(fs.readdirSync(home), []);
  const file = path.join(home, '.claude.json');
  const original = '{"mcpServers":{"study_studio":{"command":"old"}}}';
  fs.writeFileSync(file, original);
  assert.equal(await run('claude'), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(home), ['.claude.json']);
});

async function captureOutput(fn) {
  const chunks = [];
  const original = console.log;
  console.log = (...args) => chunks.push(args.join(' '));
  try {
    const code = await fn();
    return { code, output: chunks.join('\n') };
  } finally {
    console.log = original;
  }
}

test('JSONC upsert preserves comments, unrelated keys and merged entry settings', () => {
  const source = [
    '{',
    '  // top level comment',
    '  "mcpServers": {',
    '    /* another server must stay */',
    '    "other": { "command": "other" }',
    '  },',
    '  "theme": "dark",',
    '}',
    '',
  ].join('\n');
  const first = upsertJsonMcpText(source, { entry });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  const value = parseJsonc(first.text).value;
  assert.equal(value.mcpServers.other.command, 'other');
  assert.deepEqual(value.mcpServers['study-studio'], entry);
  assert.equal(value.theme, 'dark');
  assert.match(first.text, /top level comment/);
  assert.match(first.text, /another server must stay/);

  const second = upsertJsonMcpText(first.text, { entry });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);

  const withExtras = source.replace(
    '"other": { "command": "other" }',
    '"other": { "command": "other" },\n    "study-studio": { "command": "old", "args": [], "env": { "KEEP": "1" } }'
  );
  const merged = upsertJsonMcpText(withExtras, { entry });
  assert.equal(merged.ok, true);
  const mergedValue = parseJsonc(merged.text).value;
  assert.equal(mergedValue.mcpServers['study-studio'].env.KEEP, '1');
  assert.equal(mergedValue.mcpServers['study-studio'].command, 'node');
  assert.match(merged.text, /top level comment/);
});

test('unsupported JSONC structures fall back to a manual snippet without writing', () => {
  const result = upsertJsonMcpText('{"mcpServers":"not-an-object"}', { entry });
  assert.equal(result.ok, false);
  assert.equal(result.manual, true);
  assert.match(result.reason, /mcpServers/);
  assert.match(result.snippet, /study-studio/);

  const invalid = upsertJsonMcpText('{ definitely not json', { entry });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.manual, true);

  const vscode = upsertJsonMcpText('{"servers":{}}', {
    rootKey: 'servers',
    entry: { type: 'stdio', command: 'node', args: ['server.mjs'] },
  });
  assert.equal(vscode.ok, true);
  assert.equal(parseJsonc(vscode.text).value.servers['study-studio'].type, 'stdio');
});

test('Windsurf and VS Code paths are derived from the supplied home', () => {
  const home = path.resolve('/tmp/study-home');
  assert.equal(windsurfMcpPath(home), path.join(home, '.codeium', 'windsurf', 'mcp_config.json'));
  assert.equal(
    vscodeUserMcpPath(home, 'win32'),
    path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')
  );
  assert.equal(
    vscodeUserMcpPath(home, 'darwin'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
  );
  assert.equal(vscodeUserMcpPath(home, 'linux'), path.join(home, '.config', 'Code', 'User', 'mcp.json'));
});

test('installer writes Windsurf and VS Code configs inside an isolated HOME idempotently', async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), '.study-clients-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...args) => captureOutput(() => main(['--home=' + home, ...args]));

  await run('--target=windsurf');
  await run('--target=windsurf');
  const windsurfFile = windsurfMcpPath(home);
  const windsurf = JSON.parse(fs.readFileSync(windsurfFile, 'utf8'));
  assert.equal(windsurf.mcpServers['study-studio'].command, process.execPath.replace(/\\/g, '/'));
  assert.equal(
    fs.readdirSync(path.dirname(windsurfFile)).filter((name) => name.includes('.bak.')).length,
    0
  );
  assert.ok(!windsurfFile.includes('${STUDY_WORKSPACE}'));

  await run('--target=vscode');
  await run('--target=vscode');
  const vscodeFile = vscodeUserMcpPath(home, process.platform);
  const vscode = JSON.parse(fs.readFileSync(vscodeFile, 'utf8'));
  assert.equal(vscode.servers['study-studio'].type, 'stdio');
  assert.equal(vscode.servers['study-studio'].command, process.execPath.replace(/\\/g, '/'));
  assert.equal(
    fs.readdirSync(path.dirname(vscodeFile)).filter((name) => name.includes('.bak.')).length,
    0
  );

  const files = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(home);
  for (const file of files) assert.ok(file.startsWith(home + path.sep), file);
  assert.equal(files.filter((file) => !file.includes('.bak.')).length, 2);
});

test('Windsurf JSONC comments survive a real install', async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), '.study-jsonc-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = windsurfMcpPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    '{\n  // keep me\n  "mcpServers": {\n    "other": { "command": "other" }\n  },\n  "theme": "dark"\n}\n'
  );
  const run = () => captureOutput(() => main(['--target=windsurf', '--home=' + home]));
  await run();
  await run();
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /keep me/);
  assert.equal(parseJsonc(text).value.mcpServers.other.command, 'other');
  assert.equal(parseJsonc(text).value.mcpServers['study-studio'].command, process.execPath.replace(/\\/g, '/'));
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.bak.')).length, 1);
});

test('auto detection previews Windsurf and VS Code without writing', async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), '.study-detect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.codeium', 'windsurf'), { recursive: true });
  fs.mkdirSync(path.dirname(vscodeUserMcpPath(home, process.platform)), { recursive: true });
  const { output } = await captureOutput(() => main(['--target=auto', '--dry-run', '--home=' + home]));
  assert.match(output, /windsurf/);
  assert.match(output, /vscode/);
  assert.ok(!fs.existsSync(windsurfMcpPath(home)));
  assert.ok(!fs.existsSync(vscodeUserMcpPath(home, process.platform)));
});

test('print output documents stdio configs and honest Antigravity/DSH guidance', async () => {
  const { output } = await captureOutput(() => main(['--target=print']));
  assert.match(output, /mcpServers/);
  assert.match(output, /"servers"/);
  assert.match(output, /Windsurf/);
  assert.match(output, /VS Code/);
  assert.match(output, /Antigravity \/ DSH/);
  assert.match(output, /没有逐|不声称|未逐个/);
});
