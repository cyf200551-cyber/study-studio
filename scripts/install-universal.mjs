#!/usr/bin/env node
/**
 * Universal Study Studio Installer
 * Installs the shared study-studio MCP server + study-mentor skill into
 * Claude Code, Codex, Cursor, Windsurf, VS Code and generic ~/.agents clients,
 * and generates a standalone DSH headless YAML --patch overlay, while keeping a
 * single shared state directory and standalone web panel at
 * http://127.0.0.1:18923.
 *
 * Safety rules:
 * - Only known, per-client config paths derived from the user's home directory
 *   are written. Unknown targets are reported, never guessed.
 * - JSON/JSONC files preserve unrelated keys and comments. If a file cannot be
 *   updated safely, the installer prints a manual snippet and leaves it alone.
 * - Every write is atomic, backed up once, and idempotent: a repeat install
 *   with the same values does not touch the file again.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const NODE_BIN = process.execPath.replace(/\\/g, '/');
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'server', 'index.mjs').replace(/\\/g, '/');
const SKILL_SRC = path.join(PLUGIN_ROOT, 'skills', 'study-mentor', 'SKILL.md');
const WEB_URL = `http://127.0.0.1:${process.env.STUDY_WEB_PORT || 18923}`;

// DSH headless reads an extra patch-list overlay, not the JSON mcpServers shape
// used by the other clients. Keep the generated overlay standalone so it never
// edits an existing DSH profile or credentials file.
const DSH_PROFILE = 'headless';
const DSH_OVERLAY_FILENAME = 'study-studio.mcp.yml';
const DSH_ENTRY_ID = 'mcp-study-studio';
const DSH_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client';
const DSH_SERVER_NAME = 'study';
const DSH_NODE_BIN = process.execPath;
const DSH_SERVER_ENTRY = path.resolve(PLUGIN_ROOT, 'server', 'index.mjs');
const DSH_VERIFY_PROMPT = '调用 study_get_snapshot，读出当前课程标题并原样告诉我。';

const MCP_ENTRY = {
  command: NODE_BIN,
  args: [SERVER_ENTRY],
};

const VSCODE_ENTRY = {
  type: 'stdio',
  command: NODE_BIN,
  args: [SERVER_ENTRY],
};

/* ------------------------------------------------------------------ */
/* JSONC parsing / editing                                            */
/* ------------------------------------------------------------------ */

function jsoncError(message, position) {
  const error = new Error(`${message} (at ${position})`);
  error.code = 'JSONC_PARSE';
  return error;
}

/**
 * Parse JSON with comments and trailing commas into value + source-range
 * nodes. The ranges let the installer splice one property without rewriting
 * (and therefore without destroying) the rest of the user's file.
 */
export function parseJsonc(text) {
  const source = String(text ?? '');
  const length = source.length;
  let index = 0;

  function skip() {
    while (index < length) {
      const ch = source[index];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') {
        index += 1;
        continue;
      }
      if (ch === '/' && source[index + 1] === '/') {
        index += 2;
        while (index < length && source[index] !== '\n' && source[index] !== '\r') index += 1;
        continue;
      }
      if (ch === '/' && source[index + 1] === '*') {
        index += 2;
        while (index < length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
        if (index >= length) throw jsoncError('Unterminated block comment', index);
        index += 2;
        continue;
      }
      break;
    }
  }

  function parseString() {
    const start = index;
    if (source[index] !== '"') throw jsoncError('Expected a string', index);
    index += 1;
    let value = '';
    while (index < length) {
      const ch = source[index];
      index += 1;
      if (ch === '"') return { type: 'string', value, start, end: index };
      if (ch === '\\') {
        const esc = source[index];
        index += 1;
        if (esc === undefined) throw jsoncError('Bad escape', index);
        if (esc === 'u') {
          const hex = source.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw jsoncError('Bad unicode escape', index);
          value += String.fromCharCode(parseInt(hex, 16));
          index += 4;
          continue;
        }
        const escapes = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (!(esc in escapes)) throw jsoncError('Bad escape', index);
        value += escapes[esc];
        continue;
      }
      if (ch === '\n' || ch === '\r') throw jsoncError('Newline inside string', index);
      value += ch;
    }
    throw jsoncError('Unterminated string', start);
  }

  function parseObject() {
    const start = index;
    index += 1;
    const members = [];
    skip();
    if (source[index] === '}') {
      index += 1;
      return { type: 'object', start, end: index, members, value: {} };
    }
    while (true) {
      skip();
      if (source[index] !== '"') throw jsoncError('Expected an object key', index);
      const keyNode = parseString();
      skip();
      if (source[index] !== ':') throw jsoncError('Expected a colon after object key', index);
      index += 1;
      const valueNode = parseValue();
      members.push({ key: keyNode.value, keyNode, valueNode });
      skip();
      if (source[index] === ',') {
        index += 1;
        skip();
        if (source[index] === '}') {
          index += 1;
          break;
        }
        continue;
      }
      if (source[index] === '}') {
        index += 1;
        break;
      }
      throw jsoncError('Expected a comma or closing brace', index);
    }
    const value = {};
    for (const member of members) value[member.key] = member.valueNode.value;
    return { type: 'object', start, end: index, members, value };
  }

  function parseArray() {
    const start = index;
    index += 1;
    const items = [];
    skip();
    if (source[index] === ']') {
      index += 1;
      return { type: 'array', start, end: index, items, value: [] };
    }
    while (true) {
      items.push(parseValue());
      skip();
      if (source[index] === ',') {
        index += 1;
        skip();
        if (source[index] === ']') {
          index += 1;
          break;
        }
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        break;
      }
      throw jsoncError('Expected a comma or closing bracket', index);
    }
    return { type: 'array', start, end: index, items, value: items.map((item) => item.value) };
  }

  function parseValue() {
    skip();
    const start = index;
    const ch = source[index];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    const match = source.slice(index).match(/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/);
    if (!match) throw jsoncError('Unexpected token', index);
    index += match[0].length;
    const raw = match[0];
    const value = raw === 'true' ? true : raw === 'false' ? false : raw === 'null' ? null : Number(raw);
    return { type: 'literal', value, start, end: index };
  }

  const root = parseValue();
  skip();
  if (index < length) throw jsoncError('Trailing content after the root value', index);
  return root;
}

function findMember(objectNode, key) {
  if (!objectNode || objectNode.type !== 'object') return null;
  for (let i = objectNode.members.length - 1; i >= 0; i -= 1) {
    if (objectNode.members[i].key === key) return objectNode.members[i];
  }
  return null;
}

function detectNewline(text) {
  return String(text).includes('\r\n') ? '\r\n' : '\n';
}

function lineIndentAt(text, position) {
  const before = String(text).slice(0, position);
  const lineStart = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
  const prefix = before.slice(lineStart);
  const match = prefix.match(/^[ \t]*/);
  return match ? match[0] : '';
}

function indentUnit(text) {
  const match = String(text).match(/^([ \t]+)"/m);
  return match ? match[1] : '  ';
}

function formatValue(value, baseIndent, newline) {
  return JSON.stringify(value, null, 2).replace(/\n/g, newline + baseIndent);
}

function nextSignificant(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    return { index: i, char: ch };
  }
  return { index: text.length, char: '' };
}

function appendMember(text, objectNode, key, value, propertyIndent) {
  const newline = detectNewline(text);
  const parentIndent = lineIndentAt(text, objectNode.start);
  const members = objectNode.members;
  const rendered = `"${key}": ${formatValue(value, propertyIndent, newline)}`;

  if (members.length === 0) {
    const insertion = `${newline}${propertyIndent}${rendered}${newline}${parentIndent}`;
    return text.slice(0, objectNode.start + 1) + insertion + text.slice(objectNode.start + 1);
  }

  const last = members[members.length - 1];
  const afterValue = nextSignificant(text, last.valueNode.end);
  if (afterValue.char === ',') {
    const insertion = `${newline}${propertyIndent}${rendered}`;
    return text.slice(0, afterValue.index + 1) + insertion + text.slice(afterValue.index + 1);
  }

  const insertion = `,${newline}${propertyIndent}${rendered}`;
  return text.slice(0, last.valueNode.end) + insertion + text.slice(last.valueNode.end);
}

function replaceRange(text, start, end, replacement) {
  return text.slice(0, start) + replacement + text.slice(end);
}

function manual(reason, snippet) {
  return { ok: false, manual: true, reason, snippet };
}

/**
 * Upsert one MCP server entry inside a JSON/JSONC object. Returns
 * `{ ok: true, text, changed }` or `{ ok: false, manual: true, reason, snippet }`.
 * A manual result means the caller must not write the file.
 */
export function upsertJsonMcpText(source, options = {}) {
  const {
    rootKey = 'mcpServers',
    entryKey = 'study-studio',
    entry,
    snippet = JSON.stringify({ [rootKey]: { [entryKey]: entry } }, null, 2) + '\n',
  } = options;
  if (!entry || typeof entry !== 'object') throw new Error('MCP entry is required');

  const text = String(source ?? '');
  const newline = detectNewline(text);
  if (!text.trim()) {
    return {
      ok: true,
      changed: true,
      text: JSON.stringify({ [rootKey]: { [entryKey]: entry } }, null, 2) + newline,
    };
  }

  let root;
  try {
    root = parseJsonc(text);
  } catch (error) {
    const structural = String(text).replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '').trim();
    if (!structural) {
      return {
        ok: true,
        changed: true,
        text: text.trimEnd() + newline + JSON.stringify({ [rootKey]: { [entryKey]: entry } }, null, 2) + newline,
      };
    }
    return manual(`无法解析 JSON/JSONC：${error.message}`, snippet);
  }

  if (root.type !== 'object') {
    return manual('配置文件根节点不是 JSON 对象，未自动改写', snippet);
  }

  const section = findMember(root, rootKey);
  let updated;
  let desired = entry;

  if (!section) {
    const propertyIndent = root.members.length
      ? lineIndentAt(text, root.members[0].keyNode.start)
      : indentUnit(text);
    updated = appendMember(text, root, rootKey, { [entryKey]: entry }, propertyIndent);
  } else {
    if (section.valueNode.type !== 'object') {
      return manual(`"${rootKey}" 不是 JSON 对象，未自动改写`, snippet);
    }
    const current = findMember(section.valueNode, entryKey);
    if (entryKey === 'study-studio' && findMember(section.valueNode, 'study_studio')) {
      return manual('已有 study_studio 别名，请核对原配置和学习目录，避免重复注册', snippet);
    }
    if (current) {
      if (current.valueNode.type !== 'object') {
        return manual(`"${rootKey}.${entryKey}" 不是 JSON 对象，未自动改写`, snippet);
      }
      const args = current.valueNode.value.args;
      if (args !== undefined && !Array.isArray(args)) return manual('无法安全合并启动参数', snippet);
      if (args?.length > 1) {
        if (!args.slice(1).every(arg => typeof arg === 'string' && /^--(data_dir|port)=.+/.test(arg))) {
          return manual('已有自定义启动参数，请手动合并', snippet);
        }
        desired = { ...entry, args: [...entry.args, ...args.slice(1)] };
      }
      const merged = { ...current.valueNode.value, ...desired };
      if (JSON.stringify(merged) === JSON.stringify(current.valueNode.value)) {
        return { ok: true, changed: false, text };
      }
      const baseIndent = lineIndentAt(text, current.keyNode.start);
      const replacement = formatValue(merged, baseIndent, detectNewline(text));
      updated = replaceRange(text, current.valueNode.start, current.valueNode.end, replacement);
    } else {
      const sectionIndent = lineIndentAt(text, section.keyNode.start);
      const propertyIndent = sectionIndent + indentUnit(text);
      updated = appendMember(text, section.valueNode, entryKey, entry, propertyIndent);
    }
  }

  try {
    const check = parseJsonc(updated);
    const actual = check.value?.[rootKey]?.[entryKey];
    if (!actual || JSON.stringify(actual) !== JSON.stringify({ ...actual, ...desired })) {
      throw new Error('updated entry did not round-trip');
    }
  } catch (error) {
    return manual(`改写后的配置无法通过自检：${error.message}`, snippet);
  }

  return { ok: true, changed: updated !== text, text: updated };
}

/* ------------------------------------------------------------------ */
/* File helpers                                                       */
/* ------------------------------------------------------------------ */

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bak = `${filePath}.bak.${Date.now()}`;
  fs.copyFileSync(filePath, bak);
  return bak;
}

function writeFileAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function reportManual(filePath, reason, snippet) {
  console.warn(`[MANUAL] ${filePath} 未自动改写：${reason}`);
  console.warn('请把下面这段手动合并进该文件（不会覆盖你已有的配置）：');
  console.warn(snippet.trimEnd());
}

/**
 * Safely upsert a JSON/JSONC MCP config file. Returns `{ changed, manual }`.
 */
export function upsertJsonMcp(filePath, options = {}) {
  const snippet = options.snippet || JSON.stringify({ [options.rootKey || 'mcpServers']: { [options.entryKey || 'study-studio']: options.entry } }, null, 2) + '\n';
  const original = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  const result = upsertJsonMcpText(original ?? '', { ...options, snippet });
  if (!result.ok) {
    reportManual(filePath, result.reason, result.snippet);
    return { changed: false, manual: true, reason: result.reason, snippet: result.snippet };
  }
  if (!result.changed) return { changed: false, manual: false };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  backupFile(filePath);
  writeFileAtomic(filePath, result.text);
  console.log(`[OK] MCP config updated: ${filePath}`);
  return { changed: true, manual: false };
}

/* ------------------------------------------------------------------ */
/* DSH headless YAML overlay                                          */
/* ------------------------------------------------------------------ */

export function dshOverlayPath(home = os.homedir()) {
  return path.join(home, '.dsh', DSH_OVERLAY_FILENAME);
}

/**
 * Quote one YAML scalar with single quotes. Single-quoted YAML keeps
 * backslashes literal (safe for Windows paths) and doubles embedded quotes.
 * Control characters are rejected because a path cannot contain them and they
 * would otherwise change the YAML structure.
 */
export function dshYamlString(value) {
  const text = String(value ?? '');
  if (!text) throw new Error('DSH overlay path is empty');
  if (/[\u0000-\u001F\u007F]/.test(text)) {
    throw new Error('DSH overlay path contains a control character');
  }
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * Build the patch-list overlay DSH headless accepts. The entry shape was
 * verified against DSH headless on Windows: top-level `- insert:` with a list
 * containing the dsh-mcp-client entry. `command` and `args[0]` are absolute.
 */
export function buildDshOverlayText(options = {}) {
  const command = options.command ?? DSH_NODE_BIN;
  const serverEntry = options.serverEntry ?? DSH_SERVER_ENTRY;
  for (const [label, value] of [['command', command], ['serverEntry', serverEntry]]) {
    if (!path.isAbsolute(String(value))) {
      throw new Error(`DSH overlay ${label} must be an absolute path: ${value}`);
    }
  }
  return [
    '# Study Studio DSH headless overlay. Generated by scripts/install-universal.mjs.',
    `# Apply with: dsh ${DSH_PROFILE} --patch <this file> "<task>"`,
    '# Standalone: this file does not edit profiles/headless/cordis.patch.yml,',
    '# cordis.yml, package.json, or any credentials file.',
    '- insert:',
    `    - id: ${DSH_ENTRY_ID}`,
    `      name: ${dshYamlString(DSH_CLIENT_PACKAGE)}`,
    '      config:',
    `        serverName: ${DSH_SERVER_NAME}`,
    '        transport: stdio',
    `        command: ${dshYamlString(command)}`,
    '        args:',
    `          - ${dshYamlString(serverEntry)}`,
    '',
  ].join('\n');
}

function shellQuote(value, platform = process.platform) {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new Error('DSH overlay path contains a newline');
  if (platform === 'win32') return `"${text.replace(/"/g, '""')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export function dshHeadlessCommand(overlayPath = dshOverlayPath(), platform = process.platform) {
  if (!path.isAbsolute(String(overlayPath))) {
    throw new Error(`DSH overlay path must be absolute: ${overlayPath}`);
  }
  return `dsh ${DSH_PROFILE} --patch ${shellQuote(overlayPath, platform)} ${shellQuote(DSH_VERIFY_PROMPT, platform)}`;
}

export function installDsh(home = os.homedir(), options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    console.warn('[WARN] DSH headless 目前只在 Windows 做过真机验证；当前系统的结果未验证。');
  }
  const overlayPath = dshOverlayPath(home);
  const text = buildDshOverlayText(options);
  const invocation = dshHeadlessCommand(overlayPath, platform);
  const existing = fs.existsSync(overlayPath) ? fs.readFileSync(overlayPath, 'utf8') : null;

  if (options.dryRun) {
    console.log(`[DRY-RUN] DSH overlay would be written: ${overlayPath}`);
    console.log(text.trimEnd());
    console.log(`[DRY-RUN] DSH headless invocation:\n${invocation}`);
    return { changed: false, manual: false, dryRun: true, overlayPath };
  }

  if (existing === text) {
    console.log(`[OK] DSH overlay unchanged: ${overlayPath}`);
    console.log(`[DSH] Apply with:\n${invocation}`);
    return { changed: false, manual: false, overlayPath };
  }

  if (existing && /--(?:data_dir|port)=|STUDY_(?:DATA_DIR|WEB_PORT)/.test(existing)) {
    console.warn('[MANUAL] DSH 覆盖层含自定义学习目录或端口，已保留原文件，请手动更新路径。');
    return { changed: false, manual: true, overlayPath };
  }

  if (existing !== null) {
    const backup = backupFile(overlayPath);
    if (backup) console.log(`[OK] DSH overlay backup: ${backup}`);
  }
  writeFileAtomic(overlayPath, text);
  console.log(`[OK] DSH overlay written: ${overlayPath}`);
  console.log(text.trimEnd());
  console.log(`[DSH] Apply with:\n${invocation}`);
  return { changed: true, manual: false, overlayPath };
}

/* ------------------------------------------------------------------ */
/* Codex TOML                                                         */
/* ------------------------------------------------------------------ */

export function upsertCodexTomlText(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  // A heading inside a multiline TOML string must never be interpreted as a table.
  if (lines.some(line => /"""|'''/.test(line))) throw new Error('Multiline TOML strings require manual installation');
  const target = /^\s*\[mcp_servers\.study[-_]studio\]\s*(?:#.*)?$/;
  const sections = lines.flatMap((line, i) => target.test(line) ? [i] : []);
  if (sections.length > 1) throw new Error('Ambiguous Study Studio TOML sections');
  const settings = ['command = ' + JSON.stringify(NODE_BIN),
    'args = ' + JSON.stringify(MCP_ENTRY.args)];
  if (!sections.length) return (source.trimEnd() ? source.trimEnd() + newline + newline : '') +
    ['[mcp_servers.study-studio]', ...settings, ''].join(newline);
  const start = sections[0] + 1;
  let end = start;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const retained = lines.slice(start, end).filter(line => {
    if (/^\s*args\s*=/.test(line)) {
      const match = line.match(/^\s*args\s*=\s*(\[.*\])\s*(?:#.*)?$/);
      if (!match) throw new Error('Multiline args require manual installation');
      let args;
      try { args = JSON.parse(match[1]); }
      catch { throw new Error('Custom TOML args require manual installation'); }
      if (!args.slice(1).every(arg => typeof arg === 'string' && /^--(data_dir|port)=.+/.test(arg))) {
        throw new Error('Custom startup arguments require manual installation');
      }
      settings[1] = 'args = ' + JSON.stringify([...MCP_ENTRY.args, ...args.slice(1)]);
    }
    return !/^\s*(command|args)\s*=/.test(line);
  });
  return [...lines.slice(0, start), ...settings, ...retained, ...lines.slice(end)].join(newline);
}

function upsertCodexToml(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const source = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const updated = upsertCodexTomlText(source);
  if (updated === source) return { changed: false };
  if (upsertCodexTomlText(updated) !== updated) throw new Error('Invalid Codex config update');
  backupFile(filePath);
  writeFileAtomic(filePath, updated);
  console.log(`[OK] Codex TOML updated: ${filePath}`);
  return { changed: true };
}

/* ------------------------------------------------------------------ */
/* Known target paths and detectors                                   */
/* ------------------------------------------------------------------ */

export function windsurfMcpPath(home = os.homedir()) {
  return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
}

export function vscodeUserMcpPath(home = os.homedir(), platform = process.platform) {
  if (platform === 'win32') {
    // Derive from home instead of APPDATA so isolated HOME/userprofile tests
    // can never reach the real user's VS Code profile.
    return path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  return path.join(home, '.config', 'Code', 'User', 'mcp.json');
}

function claudePaths(home) {
  return {
    config: path.join(home, '.claude.json'),
    skill: path.join(home, '.claude', 'skills', 'study-mentor'),
  };
}

function codexPaths(home) {
  return {
    config: path.join(home, '.codex', 'config.toml'),
    skill: path.join(home, '.codex', 'skills', 'study-mentor'),
  };
}

function cursorPaths(home) {
  return { config: path.join(home, '.cursor', 'mcp.json') };
}

function windsurfPaths(home) {
  return { config: windsurfMcpPath(home) };
}

function vscodePaths(home, platform) {
  return { config: vscodeUserMcpPath(home, platform) };
}

function agentsPaths(home) {
  return { skill: path.join(home, '.agents', 'skills', 'study-mentor') };
}

const TARGETS = ['claude', 'codex', 'cursor', 'windsurf', 'vscode', 'agents', 'dsh'];

function detectTargets(home, platform) {
  const detected = [];
  const exists = (target) => fs.existsSync(target);
  if (exists(path.join(home, '.claude')) || exists(path.join(home, '.claude.json'))) detected.push('claude');
  if (exists(path.join(home, '.codex'))) detected.push('codex');
  if (exists(path.join(home, '.cursor'))) detected.push('cursor');
  if (exists(path.join(home, '.codeium', 'windsurf')) || exists(windsurfMcpPath(home))) detected.push('windsurf');
  if (exists(path.dirname(vscodeUserMcpPath(home, platform)))) detected.push('vscode');
  if (exists(path.join(home, '.agents'))) detected.push('agents');
  if (exists(path.join(home, '.dsh'))) detected.push('dsh');
  return detected;
}

/* ------------------------------------------------------------------ */
/* Skill + install orchestration                                      */
/* ------------------------------------------------------------------ */

function installSkill(destDir) {
  if (!fs.existsSync(SKILL_SRC)) return { changed: false };
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, 'SKILL.md');
  if (fs.existsSync(destFile)) {
    if (fs.readFileSync(destFile).equals(fs.readFileSync(SKILL_SRC))) return { changed: false };
    backupFile(destFile);
  }
  writeFileAtomic(destFile, fs.readFileSync(SKILL_SRC));
  console.log(`[OK] Skill installed: ${destFile}`);
  return { changed: true };
}

function installTarget(key, home, platform, options = {}) {
  if (key === 'dsh') {
    return installDsh(home, { ...options, platform });
  }
  if (key === 'claude') {
    const paths = claudePaths(home);
    const result = upsertJsonMcp(paths.config, { rootKey: 'mcpServers', entry: MCP_ENTRY });
    if (!result.manual) installSkill(paths.skill);
    return result;
  }
  if (key === 'codex') {
    const paths = codexPaths(home);
    const result = upsertCodexToml(paths.config);
    installSkill(paths.skill);
    return result;
  }
  if (key === 'cursor') {
    return upsertJsonMcp(cursorPaths(home).config, { rootKey: 'mcpServers', entry: MCP_ENTRY });
  }
  if (key === 'windsurf') {
    return upsertJsonMcp(windsurfPaths(home).config, { rootKey: 'mcpServers', entry: MCP_ENTRY });
  }
  if (key === 'vscode') {
    return upsertJsonMcp(vscodePaths(home, platform).config, {
      rootKey: 'servers',
      entry: VSCODE_ENTRY,
    });
  }
  if (key === 'agents') {
    return installSkill(agentsPaths(home).skill);
  }
  console.warn(`[WARN] Unknown target: ${key}`);
  return { changed: false, unknown: true };
}

function printManualConfig() {
  console.log('=== Universal Study Studio MCP Config (JSON: Claude Code / Cursor / Windsurf) ===');
  console.log(JSON.stringify({ mcpServers: { 'study-studio': MCP_ENTRY } }, null, 2));
  console.log('\n=== VS Code mcp.json (user profile) ===');
  console.log(JSON.stringify({ servers: { 'study-studio': VSCODE_ENTRY } }, null, 2));
  console.log('\n=== Codex TOML (~/.codex/config.toml) ===');
  console.log(`[mcp_servers.study-studio]\ncommand = ${JSON.stringify(NODE_BIN)}\nargs = ${JSON.stringify(MCP_ENTRY.args)}`);
  console.log('\n=== Windsurf (~/.codeium/windsurf/mcp_config.json) ===');
  console.log(JSON.stringify({ mcpServers: { 'study-studio': MCP_ENTRY } }, null, 2));
  console.log('\n=== Antigravity / DSH ===');
  console.log('Antigravity 可使用上面的通用 stdio 配置（command + args）或仓库已有的原生插件入口。');
  console.log('DSH headless（Windows 已实测）不使用 .mcp.json，而是使用下面的 --patch 覆盖层：');
  const overlay = dshOverlayPath(os.homedir());
  console.log(buildDshOverlayText().trimEnd());
  console.log(`\n写入 ${overlay} 后执行：`);
  console.log(dshHeadlessCommand(overlay));
  console.log('DSH V4.1 Flash 在 Windows headless 下实际调用过 study_get_snapshot 并读出课程标题；');
  console.log('其他 DSH profile（web / tui / desktop / acp 等）未验证，其他系统也未验证。');
  console.log('除 DSH headless（Windows）外，本项目不声称已在每个 IDE/版本上做真机验证。');
  console.log(`\n=== Standalone Panel URL (Orca Browser / Any Browser) ===\n${WEB_URL}`);
}

export async function main(argv = process.argv.slice(2)) {
  const args = argv;
  const targetArg = args.find((a) => a.startsWith('--target='))?.slice('--target='.length) || 'print';
  const homeArg = args.find((a) => a.startsWith('--home='))?.slice('--home='.length);
  const home = homeArg ? path.resolve(homeArg) : os.homedir();
  const platform = process.platform;
  const dryRun = args.includes('--dry-run');

  if (targetArg === 'print') {
    printManualConfig();
    console.log(`\nRun with --target=auto | ${TARGETS.join(' | ')} to install.`);
    return 0;
  }

  let targets = targetArg === 'all' ? [...TARGETS] : targetArg.split(',').map((t) => t.trim()).filter(Boolean);
  if (targetArg !== 'auto' && (!targets.length || targets.some(key => !TARGETS.includes(key)))) {
    console.warn('[WARN] 未知安装目标，请使用 --target=print 查看支持的客户端。');
    return 1;
  }

  if (targetArg === 'auto') {
    targets = detectTargets(home, platform);
    if (!targets.length) {
      console.log('未发现支持的配置目录。可用 --target=print 查看手动接入配置。');
      return 0;
    }
    console.log('识别到的安装目标：' + targets.join(', '));
    if (dryRun) {
      if (targets.includes('dsh')) installDsh(home, { dryRun: true, platform });
      return 0;
    }
    if (!args.includes('--yes')) {
      if (!process.stdin.isTTY) {
        console.log('确认后使用 --target=auto --yes 执行安装。');
        return 0;
      }
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if (!/^y(es)?$/i.test((await terminal.question('安装到以上目标？ [y/N] ')).trim())) return 0;
      } finally {
        terminal.close();
      }
    }
  } else if (dryRun) {
    console.log('安装目标：' + targets.join(', '));
    if (targets.includes('dsh')) installDsh(home, { dryRun: true, platform });
    return 0;
  }

  let manualCount = 0;
  for (const target of targets) {
    const key = target.trim();
    const result = installTarget(key, home, platform, { dryRun, platform });
    if (result?.manual) manualCount += 1;
  }

  if (manualCount > 0) {
    console.warn(`\n[NOTE] ${manualCount} 个配置文件需要手动合并；已保留原文件未改写。`);
    return 1;
  }
  console.log('\n[DONE] 已处理配置。请重新连接 MCP，调用 study_open_studio 核对实际面板地址。');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(error?.message || error);
      process.exitCode = 1;
    }
  );
}
