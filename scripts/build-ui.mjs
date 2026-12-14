import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'ui', 'src');
const distDir = path.join(root, 'ui', 'dist');

fs.mkdirSync(distDir, { recursive: true });

const css = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');

function bundleWithCli() {
  const require = createRequire(import.meta.url);
  const esbuildPath = require.resolve('esbuild');
  const esbuildRequire = createRequire(esbuildPath);
  const packageName = `@esbuild/${process.platform}-${process.arch}`;
  const binary = process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
  const executable = esbuildRequire.resolve(`${packageName}/${binary}`);
  const outFile = path.join(distDir, '.app-bundle.tmp.js');
  const run = spawnSync(
    executable,
    [
      path.join(srcDir, 'app.js'),
      '--bundle',
      '--minify',
      '--format=esm',
      '--target=es2022',
      '--charset=utf8',
      '--outfile=' + outFile,
    ],
    { stdio: 'inherit', cwd: root }
  );
  if (run.status !== 0) {
    fs.rmSync(outFile, { force: true });
    throw new Error(`esbuild CLI failed with status ${run.status ?? run.signal}`);
  }
  try {
    return fs.readFileSync(outFile, 'utf8');
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

let js;
try {
  const res = await esbuild.build({
    entryPoints: [path.join(srcDir, 'app.js')],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022'],
    charset: 'utf8',
    write: false,
  });
  js = res.outputFiles[0].text;
} catch (error) {
  // Some sandboxes deny the named pipe used by esbuild's JS service. The CLI
  // uses inherited stdio and produces byte-identical bundle options.
  if (error?.code !== 'EPERM') throw error;
  js = bundleWithCli();
}
// Escape </script> inside inline script just in case
const safeJs = js.replace(/<\/script>/gi, '<\\/script>');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Antigravity 学习工作台</title>
  <style>${css}</style>
</head>
<body>
  <div id="root"></div>
  <script type="module">${safeJs}</script>
</body>
</html>`;

const outFile = path.join(distDir, 'app.html');
fs.writeFileSync(outFile, html, 'utf8');
console.log(`Built ${outFile} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KiB)`);
