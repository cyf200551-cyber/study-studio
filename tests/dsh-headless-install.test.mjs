import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  main,
  buildDshOverlayText,
  dshHeadlessCommand,
  dshOverlayPath,
  dshYamlString,
} from '../scripts/install-universal.mjs';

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

function readOverlay(home) {
  return fs.readFileSync(dshOverlayPath(home), 'utf8');
}

function backupNames(home) {
  const dir = path.dirname(dshOverlayPath(home));
  return fs.readdirSync(dir).filter((name) => name.startsWith('study-studio.mcp.yml.bak.'));
}

test('DSH overlay is the verified top-level insert patch with absolute paths', () => {
  const serverEntry = path.resolve('server', 'index.mjs');
  const text = buildDshOverlayText({ command: process.execPath, serverEntry });
  const lines = text.split('\n');

  assert.equal(lines[4], '- insert:');
  assert.equal(lines[5], '    - id: mcp-study-studio');
  assert.equal(lines[6], "      name: '@deepseek-ai/dsh-mcp-client'");
  assert.equal(lines[7], '      config:');
  assert.equal(lines[8], '        serverName: study');
  assert.equal(lines[9], '        transport: stdio');
  assert.equal(lines[10], `        command: '${process.execPath}'`);
  assert.equal(lines[11], '        args:');
  assert.equal(lines[12], `          - '${serverEntry}'`);
  assert.equal(lines[13], '');
  assert.ok(path.isAbsolute(process.execPath));
  assert.ok(path.isAbsolute(serverEntry));
  assert.doesNotMatch(lines[4], /^\s/);
});

test('DSH YAML and command quoting survive spaces and single quotes in paths', () => {
  const root = path.resolve('.study dsh homes', "O'Brien's node");
  const command = path.join(root, 'node.exe');
  const serverEntry = path.join(root, 'server dir', 'index.mjs');
  const text = buildDshOverlayText({ command, serverEntry });

  const commandLine = text.split('\n').find((line) => line.trimStart().startsWith('command:'));
  assert.ok(commandLine, text);
  const quoted = commandLine.trim().slice('command: '.length);
  assert.equal(quoted, `'${command.replace(/'/g, "''")}'`);
  assert.equal(quoted.slice(1, -1).replace(/''/g, "'"), command);
  assert.match(text, /O''Brien''s node/);
  assert.equal(dshYamlString("a'b"), "'a''b'");

  const overlay = path.join(root, '.dsh', 'study-studio.mcp.yml');
  const invocation = dshHeadlessCommand(overlay);
  assert.match(invocation, /^dsh headless --patch /);
  assert.ok(invocation.includes('study_get_snapshot'));
  if (process.platform === 'win32') {
    assert.ok(invocation.includes(`"${overlay}"`));
  } else {
    assert.ok(invocation.includes(`'${overlay.replace(/'/g, `'\\''`)}'`));
  }
});

test('target dsh writes one isolated overlay, preserves profile/credentials, and backs up only on change', async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), '.study-dsh home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const dshDir = path.join(home, '.dsh');
  const profileDir = path.join(dshDir, 'profiles', 'headless');
  fs.mkdirSync(profileDir, { recursive: true });
  const profile = path.join(profileDir, 'cordis.patch.yml');
  const credentials = path.join(dshDir, '.credentials.yaml');
  const originalProfile = '# existing profile must stay\n- id: keep-me\n';
  const originalCredentials = 'apiKey: keep-secret\n';
  fs.writeFileSync(profile, originalProfile);
  fs.writeFileSync(credentials, originalCredentials);

  let run = await captureOutput(() => main(['--home=' + home, '--target=dsh']));
  assert.equal(run.code, 0);
  const overlay = dshOverlayPath(home);
  assert.equal(fs.readFileSync(overlay, 'utf8'), buildDshOverlayText());
  assert.ok(run.output.includes(dshHeadlessCommand(overlay)), run.output);
  assert.match(run.output, /\[OK\] DSH overlay written/);
  assert.equal(fs.readFileSync(profile, 'utf8'), originalProfile);
  assert.equal(fs.readFileSync(credentials, 'utf8'), originalCredentials);
  assert.equal(backupNames(home).length, 0);
  assert.deepEqual(
    fs.readdirSync(dshDir).sort(),
    ['.credentials.yaml', 'profiles', 'study-studio.mcp.yml'].sort()
  );
  assert.ok(!fs.readdirSync(dshDir).some((name) => name.includes('.tmp.')));

  run = await captureOutput(() => main(['--home=' + home, '--target=dsh']));
  assert.match(run.output, /DSH overlay unchanged/);
  assert.equal(backupNames(home).length, 0);
  assert.equal(fs.readFileSync(overlay, 'utf8'), buildDshOverlayText());

  const edited = '# user changed this overlay\n- insert:\n    - id: mcp-study-studio\n';
  fs.writeFileSync(overlay, edited);
  run = await captureOutput(() => main(['--home=' + home, '--target=dsh']));
  assert.match(run.output, /DSH overlay backup/);
  const backups = backupNames(home);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dshDir, backups[0]), 'utf8'), edited);
  assert.equal(fs.readFileSync(overlay, 'utf8'), buildDshOverlayText());

  run = await captureOutput(() => main(['--home=' + home, '--target=dsh']));
  assert.match(run.output, /DSH overlay unchanged/);
  assert.equal(backupNames(home).length, 1);
  assert.equal(fs.readFileSync(profile, 'utf8'), originalProfile);
  assert.equal(fs.readFileSync(credentials, 'utf8'), originalCredentials);
});

test('dsh dry-run writes nothing and auto detects .dsh', async (t) => {
  const home = fs.mkdtempSync(path.join(process.cwd(), '.study-dsh auto-'));
  const emptyHome = fs.mkdtempSync(path.join(process.cwd(), '.study-dsh dry-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(emptyHome, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });

  let run = await captureOutput(() => main(['--home=' + emptyHome, '--target=dsh', '--dry-run']));
  assert.match(run.output, /\[DRY-RUN\]/);
  assert.ok(!fs.existsSync(path.join(emptyHome, '.dsh')));

  run = await captureOutput(() => main(['--home=' + home, '--target=dsh', '--dry-run']));
  assert.match(run.output, /\[DRY-RUN\]/);
  assert.ok(run.output.includes(dshHeadlessCommand(dshOverlayPath(home))), run.output);
  assert.ok(!fs.existsSync(dshOverlayPath(home)));

  run = await captureOutput(() => main(['--home=' + home, '--target=auto', '--dry-run']));
  assert.match(run.output, /识别到的安装目标：.*dsh/);
  assert.ok(!fs.existsSync(dshOverlayPath(home)));

  run = await captureOutput(() => main(['--home=' + home, '--target=auto', '--yes']));
  assert.match(run.output, /\[OK\] DSH overlay written/);
  assert.ok(fs.existsSync(dshOverlayPath(home)));
});

test('print output and Chinese docs record the verified DSH headless scope', async () => {
  const { output } = await captureOutput(() => main(['--target=print']));
  for (const marker of [
    '- insert:',
    'mcp-study-studio',
    '@deepseek-ai/dsh-mcp-client',
    'serverName: study',
    'transport: stdio',
    'study_get_snapshot',
    'dsh headless --patch',
    '.mcp.json',
    '其他 DSH profile',
    'Windows',
  ]) {
    assert.ok(output.includes(marker), `print output missing ${marker}`);
  }

  const sources = {
    docs: fs.readFileSync('docs/install-clients.md', 'utf8'),
    readme: fs.readFileSync('README.md', 'utf8'),
    guide: fs.readFileSync('study-studio-guide.html', 'utf8'),
  };
  for (const [name, source] of Object.entries(sources)) {
    for (const marker of [
      '- insert:',
      'mcp-study-studio',
      '@deepseek-ai/dsh-mcp-client',
      'serverName: study',
      'transport: stdio',
      'study_get_snapshot',
      'dsh headless --patch',
      '.mcp.json',
      'Windows',
      '未验证',
    ]) {
      assert.ok(source.includes(marker), `${name} missing ${marker}`);
    }
  }
});
