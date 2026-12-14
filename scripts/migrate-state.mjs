import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataDir } from '../server/data-dir.mjs';

const [sourceDir] = process.argv.slice(2);
if (!sourceDir) throw new Error('请指定存放旧 study-state.json 的目录。');
const source = path.resolve(sourceDir, 'study-state.json');
const directory = resolveDataDir();
const target = path.join(directory, 'study-state.json');
const bytes = fs.readFileSync(source);
const state = JSON.parse(bytes.toString('utf8'));
if (!Array.isArray(state?.courses)) throw new Error('文件中缺少课程列表。');
fs.mkdirSync(directory, { recursive: true });
if (fs.existsSync(target)) throw new Error('目标已有学习记录，请显式选择要使用的数据目录。');
const temporary = path.join(directory, '.migration-' + randomUUID());
try {
  fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
  fs.linkSync(temporary, target);
} finally {
  fs.rmSync(temporary, { force: true });
}
console.log('已复制学习记录到 ' + target);