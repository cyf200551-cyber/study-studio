/**
 * Study Studio — File-Based Multi-Agent Dispatch Bus (Phase 3)
 *
 * Design principles:
 * - Orchestrator-Worker ("总包 + 分包"): Antigravity owns specs & acceptance;
 *   cheap models (@dsh / @qwen / @glm / @kimi / @zcode) run stateless cold-start turns.
 * - Zero Context Pollution: every turn writes a file under the explicitly configured
 *   STUDY_WORKSPACE/_agent-bus/rooms/<id>/ and injects ONLY user-toggled context
 *   capsules + SUMMARY.md within a strict 1200-token cap.
 * - Live Cost Sync: every API call logs tokens/cost into STUDY_WORKSPACE/runs/
 *   so Phase 1's top telemetry spend bar updates automatically.
 * - Safe Deliverables: fenced ```html blocks are extracted to deliverables/*.html, inspectable
 *   in the workbench, openable in browser, or saved to STUDY_WORKSPACE/apps/ with one click.
 * - Opt-in only: without an explicit STUDY_WORKSPACE this module never creates or reads
 *   a workspace directory, and query helpers return `{ available: false, reason }`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const WORKSPACE_ENV = 'STUDY_WORKSPACE';
const CONTEXT_TOKEN_LIMIT = 1200;

/**
 * Resolve the optional workspace root. Only a non-empty, already-expanded
 * STUDY_WORKSPACE is accepted; unresolved template values must never be
 * turned into a literal directory name.
 */
export function resolveWorkspaceRoot(env = process.env) {
  const raw = String(env?.[WORKSPACE_ENV] || '').trim();
  if (!raw || raw.includes('${') || raw.includes('}')) return null;
  return path.resolve(raw);
}

export function getWorkspacePaths(env = process.env) {
  const root = resolveWorkspaceRoot(env);
  if (!root) return null;
  const busRoot = path.join(root, '_agent-bus');
  return {
    root,
    busRoot,
    roomsRoot: path.join(busRoot, 'rooms'),
    runsDir: path.join(root, 'runs'),
    appsDir: path.join(root, 'apps'),
    rawKbDir: path.join(root, 'kb', 'raw'),
    kbDir: path.join(root, 'kb'),
    opsDir: path.join(root, 'ops'),
    courseProgressPath: path.join(root, 'course-progress.json'),
  };
}

function requireWorkspace(action = '文件总线派单') {
  const paths = getWorkspacePaths();
  if (!paths) {
    throw new Error(
      `${action}未启用：请显式设置 STUDY_WORKSPACE 指向工作区目录（不会使用任何默认或字面目录）。`
    );
  }
  return paths;
}

function configuredCourseProgressPath(paths) {
  const explicit = String(process.env.STUDY_LEDGER_PATH || '').trim();
  if (explicit && !explicit.includes('${') && !explicit.includes('}')) {
    return path.resolve(explicit);
  }
  return paths.courseProgressPath;
}

/** Compatibility export: null until STUDY_WORKSPACE is explicitly configured. */
export const BUS_ROOT = getWorkspacePaths()?.busRoot || null;

const API_PROVIDERS = {
  dsh: {
    id: 'dsh',
    aliases: ['dsh', 'deepseek', 'ds'],
    label: 'DeepSeek / DSH',
    icon: '🐋',
    tier: 'cheap',
    url: 'https://api.deepseek.com/chat/completions',
    keyName: 'DEEPSEEK_API_KEY',
    model: 'deepseek-chat',
    maxTokens: 3200,
    temperature: 0.6,
    rateCnyPerM: 2.0,
    systemHint: '你是用户的高性价比执行助手（DeepSeek/DSH 节点）。直接给结果、给结构、给可落地交付件，禁止空话套话，单段不超过 5 行。',
  },
  qwen: {
    id: 'qwen',
    aliases: ['qwen', 'qianwen', '千问'],
    label: 'Qwen (千问)',
    icon: '🧠',
    tier: 'cheap',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    keyName: 'DASHSCOPE_API_KEY',
    model: 'qwen-plus',
    maxTokens: 3000,
    temperature: 0.6,
    rateCnyPerM: 2.0,
    systemHint: '你是用户的便宜批量执行器（Qwen 节点）。禁止顾问腔（禁止“建议加强/考虑引入”），直接产出清晰文案、代码或清单。',
  },
  glm: {
    id: 'glm',
    aliases: ['glm', 'zhipu', '智谱'],
    label: 'GLM-4.6 (智谱)',
    icon: '💎',
    tier: 'strong',
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    keyName: 'GLM_API_KEY',
    model: 'glm-4.6',
    maxTokens: 3000,
    temperature: 0.6,
    extra: { thinking: { type: 'disabled' } },
    rateCnyPerM: 8.0,
    systemHint: '你是结构化分析与审核专家（GLM 节点）。输出紧凑、条目清晰、有理有据，直接指出漏洞或给出可执行表。',
  },
  kimi: {
    id: 'kimi',
    aliases: ['kimi', 'moonshot'],
    label: 'Kimi K3',
    icon: '🌙',
    tier: 'strong',
    url: 'https://api.moonshot.cn/v1/chat/completions',
    keyName: 'MOONSHOT_API_KEY',
    model: 'kimi-k3',
    maxTokens: 6000,
    temperature: 1,
    rateCnyPerM: 10.0,
    systemHint: '你是深度红队与方案评审专家（Kimi 节点）。直指盲区、给反例、给替代方案，不说客套话。',
  },
};

export const ROLE_PRESETS = [
  {
    id: 'copywrite',
    icon: '✍️',
    label: '文案/口播外包',
    defaultTarget: 'dsh',
    capsules: ['profile', 'habits', 'business'],
    promptTemplate: '@dsh 请按以下思路写 3 版口语化抖音/朋友圈文案（每版 150 字以内，不要官话和套话）：\n',
  },
  {
    id: 'html-mini',
    icon: '🎨',
    label: '单页HTML小制作',
    defaultTarget: 'dsh',
    capsules: ['business', 'habits'],
    promptTemplate: '@dsh 请生成一个零外部依赖的单文件 HTML 小工具（完整包裹在 ```html 代码块内，深色或简洁风格，离线可打开）：\n',
  },
  {
    id: 'redteam',
    icon: '🛡️',
    label: '异构红队挑刺',
    defaultTarget: 'kimi',
    capsules: ['profile', 'habits', 'summary'],
    promptTemplate: '@kimi 请对以下方案/内容做 1 轮红队挑刺：只列 3 个最致命漏洞 + 对应修改动作，不要客套：\n',
  },
  {
    id: 'kb-tidy',
    icon: '📚',
    label: '知识库整理派单',
    defaultTarget: 'qwen',
    capsules: ['profile', 'habits'],
    promptTemplate: '@qwen 请帮我整理以下笔记为标准知识库卡片草稿（含一句话结论、关键要点、待确认疑问，不直接写 kb/ 目录）：\n',
  },
  {
    id: 'orca-spec',
    icon: '🐳',
    label: '转 Orca 大工程',
    defaultTarget: 'orca',
    capsules: ['business', 'habits', 'summary'],
    promptTemplate: '@orca 请将当前房间共识整理为 Orca 独立 Worktree 任务书（含改动边界、验收单测命令、禁止触碰文件）：\n',
  },
  {
    id: 'gemini-prompt',
    icon: '✨',
    label: 'Gemini/豆包提词',
    defaultTarget: 'gemini',
    capsules: ['business'],
    promptTemplate: '@gemini 需要生成的图片/海报/多模态素材描述：\n',
  },
];

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function estimateTokens(text) {
  if (!text) return 0;
  // Rough CJK+Latin blended estimator (~1.35 chars per token for Chinese-heavy text)
  return Math.ceil(String(text).length / 1.4);
}

function safeSlug(name, fallback = 'item') {
  const cleaned = String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 42);
  return cleaned || fallback;
}

function readCredentialKey(keyName) {
  return process.env[keyName]?.trim() || null;
}

function sanitizeText(raw) {
  return String(raw || '')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/4\/0[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
}

/* ---------------- Context Capsules (Skills-ContextManager Pattern) ---------------- */

export function getAvailableCapsules(roomId = null) {
  const capsules = [];
  const paths = getWorkspacePaths();

  // 1. Profile (straight from compiled kb/identity.json)
  let profileBody = '';
  try {
    if (paths) {
      const coreId = path.join(paths.kbDir, 'identity.json');
      if (fs.existsSync(coreId)) {
        const id = JSON.parse(fs.readFileSync(coreId, 'utf8'));
        const o = id.owner || {};
        profileBody = `用户：${o.name}（${o.age}岁·${o.city}）｜${o.status}｜目标：${o.three_year_goal}｜偏好：${(id.decision_style || [])[0] || ''}`;
      }
    }
  } catch (_) {}
  capsules.push({
    id: 'profile',
    label: '个人画像',
    tokens: estimateTokens(profileBody) || 110,
    available: Boolean(profileBody),
    content: profileBody || '未提供个人画像。',
  });

  // 2. Habits / Redlines (straight from kb/core/rules.json)
  let habitsBody = '';
  try {
    if (paths) {
      const coreRules = path.join(paths.kbDir, 'rules.json');
      if (fs.existsSync(coreRules)) {
        const r = JSON.parse(fs.readFileSync(coreRules, 'utf8'));
        const blocks = (r.hard_blocks || []).map((b) => `- ${b.id}: ${b.short}`);
        const sc = r.style_contract || {};
        blocks.push(`- 风格：结论先行、单段<=${sc.max_lines_per_paragraph || 5}行、禁词(${(sc.banned_phrases || []).slice(0, 4).join('/')})`);
        habitsBody = blocks.join('\n');
      }
    }
  } catch (_) {}
  if (!habitsBody) {
    habitsBody = '保护隐私，核验结果后再报告。';
  }
  capsules.push({
    id: 'habits',
    label: '红线与习惯',
    tokens: estimateTokens(habitsBody),
    available: true,
    content: habitsBody,
  });

  // 3. Business & Brand Visual context (from kb/core/identity.json)
  let bizBody =
    '通用实战业务场景（可在配置中自定义品牌色与业务背景）。';
  try {
    if (paths) {
      const coreId = path.join(paths.kbDir, 'identity.json');
      if (fs.existsSync(coreId)) {
        const id = JSON.parse(fs.readFileSync(coreId, 'utf8'));
        const bv = id.brand_visual || {};
        bizBody = `${id.owner?.family_business || ''}｜品牌主色 ${bv.primary_color || '未指定'}（${bv.store_style || ''}）｜印章 ${bv.seal_asset || ''}`;
      }
    }
  } catch (_) {}
  capsules.push({
    id: 'business',
    label: '业务与视觉风格',
    tokens: estimateTokens(bizBody),
    available: true,
    content: bizBody,
  });

  // 4. 10-week study progress
  let studyBody = '';
  try {
    if (paths) {
      const p = configuredCourseProgressPath(paths);
      if (fs.existsSync(p)) {
        const cp = JSON.parse(fs.readFileSync(p, 'utf8'));
        const doing = (cp?.weeks || []).find((w) => w.status === 'doing') || (cp?.weeks || [])[0];
        if (doing) {
          const items = (doing.items || []).slice(0, 4).map((it) => `[${it.status === 'done' ? '✓' : ' '}] ${it.title || it.name || it}`).join('；');
          studyBody = `当前 10 周计划进度：${doing.week || doing.id} ${doing.title || ''}（${items}）`;
        }
      }
    }
  } catch (_) {}
  capsules.push({
    id: 'study',
    label: '10周课表进度',
    tokens: estimateTokens(studyBody) || 90,
    available: Boolean(studyBody),
    content: studyBody || '尚未配置学习计划。',
  });

  // 5. Current room SUMMARY.md
  let sumBody = '';
  if (roomId && paths) {
    const sumPath = path.join(paths.roomsRoot, roomId, 'SUMMARY.md');
    if (fs.existsSync(sumPath)) {
      sumBody = fs.readFileSync(sumPath, 'utf8').slice(0, 450).trim();
    }
  }
  capsules.push({
    id: 'summary',
    label: '房间滚动共识',
    tokens: estimateTokens(sumBody) || 40,
    available: Boolean(sumBody),
    content: sumBody,
  });

  return capsules;
}

function assembleContextPrompt(roomId, activeCapsuleIds) {
  const all = getAvailableCapsules(roomId);
  const picked = all.filter((c) => activeCapsuleIds.includes(c.id) && c.content);
  let totalTokens = 0;
  const blocks = [];

  for (const c of picked) {
    const t = estimateTokens(c.content);
    if (totalTokens + t > CONTEXT_TOKEN_LIMIT) {
      const remainChars = Math.max(80, Math.floor((CONTEXT_TOKEN_LIMIT - totalTokens) * 1.3));
      blocks.push(`【${c.label}】\n${c.content.slice(0, remainChars)}…`);
      totalTokens = CONTEXT_TOKEN_LIMIT;
      break;
    }
    blocks.push(`【${c.label}】\n${c.content}`);
    totalTokens += t;
  }

  return {
    contextText: blocks.join('\n\n'),
    injectedTokens: totalTokens,
    tokenLimit: CONTEXT_TOKEN_LIMIT,
  };
}

/* ---------------- Room File Bus Management ---------------- */

function initRoomStructure(roomId, title, capsules = ['profile', 'habits', 'summary'], paths = requireWorkspace()) {
  const dir = path.join(paths.roomsRoot, roomId);
  ensureDir(path.join(dir, 'turns'));
  ensureDir(path.join(dir, 'deliverables'));
  ensureDir(path.join(dir, 'inbox'));

  const metaPath = path.join(dir, 'room.json');
  const now = new Date().toISOString();
  const meta = {
    id: roomId,
    title: title || '新派单议题',
    createdAt: now,
    updatedAt: now,
    activeCapsules: capsules,
    turnCount: 0,
    lastTarget: 'dsh',
    totalCostCny: 0,
    totalTokens: 0,
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');

  const sumPath = path.join(dir, 'SUMMARY.md');
  if (!fs.existsSync(sumPath)) {
    fs.writeFileSync(sumPath, `# ${meta.title}\n\n- 状态：进行中\n- 当前共识：待首轮派单产出\n`, 'utf8');
  }
  return meta;
}

export function createRoom({ title = '', capsules } = {}) {
  const paths = requireWorkspace();
  ensureDir(paths.roomsRoot);
  const existing = listRoomIds(paths);
  const nextNum = existing.length + 1;
  const prefix = String(nextNum).padStart(3, '0');
  const slug = safeSlug(title, 'task');
  const roomId = `${prefix}-${slug}`;
  return initRoomStructure(roomId, title || `议题 #${prefix}`, capsules || ['profile', 'habits', 'summary'], paths);
}

function listRoomIds(paths = requireWorkspace()) {
  ensureDir(paths.roomsRoot);
  return fs
    .readdirSync(paths.roomsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(paths.roomsRoot, d.name, 'room.json')))
    .map((d) => d.name);
}

function readRoomMeta(roomId, paths = getWorkspacePaths()) {
  if (!paths) return null;
  const p = path.join(paths.roomsRoot, roomId, 'room.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeRoomMeta(roomId, meta, paths = requireWorkspace()) {
  meta.updatedAt = new Date().toISOString();
  fs.writeFileSync(path.join(paths.roomsRoot, roomId, 'room.json'), JSON.stringify(meta, null, 2), 'utf8');
}

function readTurns(roomId, paths = requireWorkspace()) {
  const turnsDir = path.join(paths.roomsRoot, roomId, 'turns');
  if (!fs.existsSync(turnsDir)) return [];
  const files = fs
    .readdirSync(turnsDir)
    .filter((f) => f.endsWith('.md'))
    .sort();
  return files.map((file) => {
    const full = path.join(turnsDir, file);
    const raw = fs.readFileSync(full, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    let meta = {};
    let body = raw;
    if (fm) {
      body = fm[2].trim();
      for (const line of fm[1].split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      }
    }
    return {
      file,
      path: full,
      role: meta.role || 'assistant',
      agent: meta.agent || 'unknown',
      label: meta.label || meta.agent || 'Agent',
      mode: meta.mode || 'normal',
      tokens: Number(meta.tokens || 0),
      costCny: Number(meta.costCny || 0),
      seconds: Number(meta.seconds || 0),
      createdAt: meta.createdAt || '',
      deliverable: meta.deliverable || '',
      body,
    };
  });
}

function listDeliverables(roomId, paths = requireWorkspace()) {
  const dir = path.join(paths.roomsRoot, roomId, 'deliverables');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(html?|md|txt|json|svg)$/i.test(f))
    .map((file) => {
      const full = path.join(dir, file);
      const st = fs.statSync(full);
      const isHtml = /\.html?$/i.test(file);
      const content = st.size <= 250_000 ? fs.readFileSync(full, 'utf8') : '';
      return {
        file,
        path: full,
        sizeBytes: st.size,
        isHtml,
        updatedAt: st.mtime.toISOString(),
        content,
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function listInbox(roomId, paths = requireWorkspace()) {
  const dir = path.join(paths.roomsRoot, roomId, 'inbox');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith('.'))
    .map((file) => {
      const full = path.join(dir, file);
      const st = fs.statSync(full);
      return { file, path: full, sizeBytes: st.size, updatedAt: st.mtime.toISOString() };
    });
}

function buildProviders(paths) {
  return [
    {
      id: 'antigravity',
      mention: '@antigravity',
      label: 'Antigravity 主控（总包/方案/验收）',
      icon: '⚡',
      tier: 'chief',
      ready: true,
    },
    ...Object.values(API_PROVIDERS).map((p) => ({
      id: p.id,
      mention: `@${p.id}`,
      label: p.label,
      icon: p.icon,
      tier: p.tier,
      ready: Boolean(readCredentialKey(p.keyName)),
    })),
    {
      id: 'zcode',
      mention: '@zcode',
      label: 'ZCode CLI',
      icon: '💠',
      tier: 'cli',
      ready: Boolean(paths && fs.existsSync(path.join(paths.opsDir, 'zcode_turn.mjs'))),
    },
    {
      id: 'orca',
      mention: '@orca',
      label: 'Orca 任务单',
      icon: '🐳',
      tier: 'handoff',
      ready: true,
    },
    {
      id: 'gemini',
      mention: '@gemini',
      label: 'Gemini/豆包提词',
      icon: '✨',
      tier: 'manual',
      ready: true,
    },
  ];
}

export function dispatchUnavailableState(reason = '文件总线未启用：请显式设置 STUDY_WORKSPACE 指向工作区目录。') {
  return {
    available: false,
    reason,
    busRoot: null,
    rooms: [],
    activeRoomId: null,
    activeRoom: null,
    capsules: getAvailableCapsules(null),
    presets: ROLE_PRESETS,
    providers: buildProviders(null),
  };
}

export function getDispatchState(selectedRoomId = null) {
  const paths = getWorkspacePaths();
  if (!paths) return dispatchUnavailableState();

  ensureDir(paths.roomsRoot);
  let ids = listRoomIds(paths);
  if (ids.length === 0) {
    initRoomStructure('001-日常派单与小制作', '日常派单与小制作', ['profile', 'habits', 'business', 'summary'], paths);
    ids = listRoomIds(paths);
  }

  const rooms = ids
    .map((id) => readRoomMeta(id, paths))
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  const activeId = selectedRoomId && rooms.some((r) => r.id === selectedRoomId) ? selectedRoomId : rooms[0].id;
  const activeRoom = readRoomMeta(activeId, paths);
  const summaryPath = path.join(paths.roomsRoot, activeId, 'SUMMARY.md');
  const summaryMd = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : '';
  const orcaTaskPath = path.join(paths.roomsRoot, activeId, 'ORCA_TASK.md');
  const capsules = getAvailableCapsules(activeId);
  const activeCaps = activeRoom.activeCapsules || ['profile', 'habits', 'summary'];
  const ctxStats = assembleContextPrompt(activeId, activeCaps);

  return {
    available: true,
    reason: '',
    busRoot: paths.busRoot,
    rooms,
    activeRoomId: activeId,
    activeRoom: {
      ...activeRoom,
      roomDir: path.join(paths.roomsRoot, activeId),
      summaryMd,
      hasOrcaTask: fs.existsSync(orcaTaskPath),
      orcaTaskPath: fs.existsSync(orcaTaskPath) ? orcaTaskPath : null,
      turns: readTurns(activeId, paths),
      deliverables: listDeliverables(activeId, paths),
      inbox: listInbox(activeId, paths),
      injectedTokens: ctxStats.injectedTokens,
      tokenLimit: CONTEXT_TOKEN_LIMIT,
    },
    capsules,
    presets: ROLE_PRESETS,
    providers: buildProviders(paths),
  };
}

export function toggleRoomCapsule(roomId, capsuleId) {
  const paths = requireWorkspace();
  const meta = readRoomMeta(roomId, paths);
  if (!meta) throw new Error(`找不到房间 ${roomId}`);
  const cur = new Set(meta.activeCapsules || []);
  if (cur.has(capsuleId)) cur.delete(capsuleId);
  else cur.add(capsuleId);
  meta.activeCapsules = Array.from(cur);
  writeRoomMeta(roomId, meta, paths);
  return getDispatchState(roomId);
}

/* ---------------- Executors & Logging ---------------- */

function writeTurnFile(roomId, seq, meta, body, paths = requireWorkspace()) {
  const file = `${String(seq).padStart(3, '0')}_${safeSlug(meta.agent, 'turn')}.md`;
  const full = path.join(paths.roomsRoot, roomId, 'turns', file);
  const fmLines = Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, ' ')}`);
  const content = `---\n${fmLines.join('\n')}\n---\n\n${body.trim()}\n`;
  fs.writeFileSync(full, content, 'utf8');
  return { file, path: full };
}

function extractHtmlDeliverable(roomId, seq, text, paths = requireWorkspace()) {
  const m = String(text || '').match(/```html\s*\r?\n([\s\S]*?)```/i);
  if (!m || !m[1]) return null;
  const html = m[1].trim();
  if (html.length < 40) return null;
  const titleM = html.match(/<title>([^<]{1,40})<\/title>/i);
  const baseName = safeSlug(titleM ? titleM[1] : `artifact-${seq}`, `artifact-${seq}`);
  const file = `${baseName}.html`;
  const full = path.join(paths.roomsRoot, roomId, 'deliverables', file);
  fs.writeFileSync(full, html, 'utf8');
  return { file, path: full, sizeBytes: Buffer.byteLength(html, 'utf8') };
}

function logRunForTelemetry(providerId, model, tokens, ok, seconds, error = '') {
  try {
    const paths = getWorkspacePaths();
    if (!paths) return;
    ensureDir(paths.runsDir);
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(
      now.getSeconds()
    ).padStart(2, '0')}`;
    const outPath = path.join(paths.runsDir, `bus-${stamp}-${providerId}.json`);
    const record = {
      source: 'study-studio-bus',
      timestamp: now.toISOString(),
      results: [
        {
          name: model,
          model,
          ok,
          seconds,
          tokens,
          error: error ? sanitizeText(error).slice(0, 140) : undefined,
        },
      ],
    };
    fs.writeFileSync(outPath, JSON.stringify(record, null, 2), 'utf8');
  } catch (_) {}
}

function updateRollingSummary(roomId, meta, agentLabel, userPrompt, replyText, deliverable, paths = requireWorkspace()) {
  const sumPath = path.join(paths.roomsRoot, roomId, 'SUMMARY.md');
  const firstLine = String(replyText || '')
    .replace(/```[\s\S]*?```/g, '[已生成代码块]')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
    .slice(0, 2)
    .join(' ')
    .slice(0, 180);

  const lines = [
    `# ${meta.title}`,
    '',
    `- 更新时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 最近指令：${String(userPrompt || '').replace(/\s+/g, ' ').slice(0, 90)}`,
    `- 最新产出（${agentLabel}）：${firstLine || '已完成本轮执行'}`,
  ];
  if (deliverable) {
    lines.push(`- 交付文件：\`deliverables/${deliverable.file}\`（${(deliverable.sizeBytes / 1024).toFixed(1)} KB）`);
  }
  fs.writeFileSync(sumPath, lines.join('\n') + '\n', 'utf8');
}

async function callApiProvider(provider, systemPrompt, userPrompt) {
  const key = readCredentialKey(provider.keyName);
  if (!key) {
    throw new Error(`未在 环境变量 找到 ${provider.keyName}`);
  }
  const body = {
    model: provider.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: provider.maxTokens,
    temperature: provider.temperature,
    ...(provider.extra || {}),
  };

  const t0 = Date.now();
  const resp = await fetch(provider.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });

  const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
  if (!resp.ok) {
    const errBody = sanitizeText(await resp.text()).slice(0, 200);
    logRunForTelemetry(provider.id, provider.model, 0, false, seconds, `HTTP ${resp.status}: ${errBody}`);
    throw new Error(`${provider.label} 调用失败 (HTTP ${resp.status}): ${errBody}`);
  }

  const json = await resp.json();
  const choice = json?.choices?.[0];
  const content = String(choice?.message?.content || '').trim();
  const tokens = Number(json?.usage?.total_tokens || estimateTokens(userPrompt + content));
  const costCny = Number(((tokens / 1_000_000) * provider.rateCnyPerM).toFixed(4));

  if (!content) {
    logRunForTelemetry(provider.id, provider.model, tokens, false, seconds, '返回内容为空');
    throw new Error(`${provider.label} 返回为空（可能思考耗尽 token 预算）`);
  }

  logRunForTelemetry(provider.id, provider.model, tokens, true, seconds);
  return { content, tokens, costCny, seconds, model: json?.model || provider.model };
}

async function callZcodeCli(fullPrompt) {
  const paths = requireWorkspace('ZCode CLI 分包');
  const script = path.join(paths.opsDir, 'zcode_turn.mjs');
  if (!fs.existsSync(script)) {
    throw new Error('找不到 STUDY_WORKSPACE/ops/zcode_turn.mjs');
  }
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: paths.root,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('ZCode CLI 执行超时（90s）'));
    }, 90_000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
      if (code === 0 && out.trim()) {
        const tokens = estimateTokens(fullPrompt + out);
        resolve({ content: out.trim(), tokens, costCny: 0, seconds, model: 'zcode-cli' });
      } else {
        reject(new Error(`ZCode CLI 退出码 ${code}：${sanitizeText(err || out).slice(0, 180)}`));
      }
    });
    child.stdin.write(fullPrompt, 'utf8');
    child.stdin.end();
  });
}

function parseMentionTarget(rawPrompt, explicitTarget) {
  let target = (explicitTarget || '').trim().toLowerCase().replace(/^@/, '');
  let cleanPrompt = String(rawPrompt || '').trim();

  const m = cleanPrompt.match(/^@([a-zA-Z0-9_\u4e00-\u9fa5-]+)\s*([\s\S]*)$/);
  if (m) {
    target = m[1].toLowerCase();
    cleanPrompt = m[2].trim();
  }

  if (!target) target = 'dsh';
  if (['antigravity', 'ag', 'chief', '主控', '总控'].includes(target)) return { target: 'antigravity', cleanPrompt };
  if (['dsh', 'deepseek', 'ds'].includes(target)) return { target: 'dsh', cleanPrompt };
  if (['qwen', 'qianwen', '千问'].includes(target)) return { target: 'qwen', cleanPrompt };
  if (['glm', 'zhipu', '智谱'].includes(target)) return { target: 'glm', cleanPrompt };
  if (['kimi', 'moonshot'].includes(target)) return { target: 'kimi', cleanPrompt };
  if (['zcode'].includes(target)) return { target: 'zcode', cleanPrompt };
  if (['orca'].includes(target)) return { target: 'orca', cleanPrompt };
  if (['gemini', 'doubao', '豆包'].includes(target)) return { target: 'gemini', cleanPrompt };
  return { target: 'dsh', cleanPrompt: rawPrompt.trim() };
}

export async function dispatchTurn({ roomId, prompt, target, redTeam = false } = {}) {
  const paths = requireWorkspace();
  const st = getDispatchState(roomId);
  if (!st.available) throw new Error(st.reason);
  const rid = st.activeRoomId;
  const meta = readRoomMeta(rid, paths);
  if (!meta) throw new Error(`找不到房间 ${rid}`);
  const { target: resolvedTarget, cleanPrompt } = parseMentionTarget(prompt, target);
  if (!cleanPrompt) {
    throw new Error('请输入要派发的任务内容');
  }

  const now = new Date().toISOString();
  const activeCaps = meta.activeCapsules || ['profile', 'habits', 'summary'];
  const { contextText, injectedTokens } = assembleContextPrompt(rid, activeCaps);

  // 1. Write user turn
  meta.turnCount = (meta.turnCount || 0) + 1;
  writeTurnFile(
    rid,
    meta.turnCount,
    {
      role: 'user',
      agent: 'user',
      label: `用户 → @${resolvedTarget}`,
      mode: redTeam ? 'redteam' : 'dispatch',
      tokens: injectedTokens,
      createdAt: now,
    },
    cleanPrompt,
    paths
  );

  // 2. Special targets: @antigravity (chief handoff), @orca & @gemini
  if (resolvedTarget === 'antigravity') {
    const userTurnFile = path.join(paths.roomsRoot, rid, 'turns', `${String(meta.turnCount).padStart(3, '0')}_user.md`);
    meta.lastTarget = 'antigravity';
    writeRoomMeta(rid, meta, paths);
    const chiefMessage = [
      `[总控派单 · 房间 ${rid}「${meta.title}」]`,
      `已写入文件总线：${userTurnFile}`,
      `房间共识：${path.join(paths.roomsRoot, rid, 'SUMMARY.md')}`,
      `已启用胶囊：${activeCaps.join(', ') || '无'}（约 ${injectedTokens} tok）`,
      '',
      '需求如下（请按总包模式判断：直接答复，或拆纲调用 study_dispatch_worker 分包给 dsh/qwen/kimi 跑完再由你验收）：',
      cleanPrompt,
    ].join('\n');
    return { target: 'antigravity', chiefMessage, state: getDispatchState(rid) };
  }

  if (resolvedTarget === 'orca') {
    const orcaPath = exportOrcaTask(rid, cleanPrompt);
    meta.turnCount += 1;
    meta.lastTarget = 'orca';
    const body = `已生成 Orca 大工程交接任务书：\`${orcaPath}\`\n\n**下一步**：在 Orca 中新建 Worktree 并把该文件作为任务简报，本工作台顶部遥测栏会自动追踪它的实时进度。`;
    writeTurnFile(rid, meta.turnCount, { role: 'assistant', agent: 'orca', label: '🐳 Orca 交接单', mode: 'handoff', createdAt: new Date().toISOString() }, body, paths);
    writeRoomMeta(rid, meta, paths);
    return { target: 'orca', state: getDispatchState(rid) };
  }

  if (resolvedTarget === 'gemini') {
    const packed = [
      contextText ? `【背景约束】\n${contextText}\n` : '',
      `【生成需求】\n${cleanPrompt}`,
      `\n【产出提示】生成完成后，请将图片/文案拖入：\`${path.join(paths.roomsRoot, rid, 'inbox')}\``,
    ]
      .filter(Boolean)
      .join('\n');
    meta.turnCount += 1;
    meta.lastTarget = 'gemini';
    const body = `Gemini / 豆包桌面客户端不开放本地接口，已为你打包精简提词（可直接复制粘贴过去）：\n\n\`\`\`text\n${packed}\n\`\`\`\n\n拿回素材后放进本房间 \`inbox/\` 目录即可接入后续流水线。`;
    writeTurnFile(rid, meta.turnCount, { role: 'assistant', agent: 'gemini', label: '✨ Gemini/豆包提词包', mode: 'manual', createdAt: new Date().toISOString() }, body, paths);
    writeRoomMeta(rid, meta, paths);
    return { target: 'gemini', copyPrompt: packed, state: getDispatchState(rid) };
  }

  // 3. Real stateless cold-start execution (@dsh / @qwen / @glm / @kimi / @zcode)
  const fullUserPrompt = contextText
    ? `${contextText}\n\n---\n【本轮任务】\n${cleanPrompt}`
    : cleanPrompt;

  let res;
  let label;
  let usedTarget = resolvedTarget;

  if (resolvedTarget === 'zcode') {
    res = await callZcodeCli(fullUserPrompt);
    label = '💠 ZCode CLI';
  } else {
    const provider = API_PROVIDERS[resolvedTarget] || API_PROVIDERS.dsh;
    usedTarget = provider.id;
    label = `${provider.icon} ${provider.label}`;
    const sys = redTeam
      ? `${provider.systemHint}\n现在处于【异构红队挑刺模式】：只跑一轮，直指 3 个最致命问题 + 具体修法，不客套。`
      : provider.systemHint;
    res = await callApiProvider(provider, sys, fullUserPrompt);
  }

  meta.turnCount += 1;
  meta.lastTarget = usedTarget;
  meta.totalTokens = (meta.totalTokens || 0) + (res.tokens || 0);
  meta.totalCostCny = Number(((meta.totalCostCny || 0) + (res.costCny || 0)).toFixed(4));

  const deliverable = extractHtmlDeliverable(rid, meta.turnCount, res.content, paths);

  writeTurnFile(
    rid,
    meta.turnCount,
    {
      role: 'assistant',
      agent: usedTarget,
      label,
      mode: redTeam ? 'redteam' : 'worker',
      tokens: res.tokens,
      costCny: res.costCny,
      seconds: res.seconds,
      deliverable: deliverable ? deliverable.file : '',
      createdAt: new Date().toISOString(),
    },
    res.content,
    paths
  );

  updateRollingSummary(rid, meta, label, cleanPrompt, res.content, deliverable, paths);
  writeRoomMeta(rid, meta, paths);

  return {
    target: usedTarget,
    tokens: res.tokens,
    costCny: res.costCny,
    seconds: res.seconds,
    deliverable,
    state: getDispatchState(rid),
  };
}

export async function runHeterogeneousRedTeam(roomId) {
  const st = getDispatchState(roomId);
  const rid = st.activeRoomId;
  const turns = st.activeRoom.turns || [];
  const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant');
  if (!lastAssistant) {
    throw new Error('当前房间还没有可评审的产出，先派发一轮任务吧');
  }

  // Pick a DIFFERENT vendor from whoever produced the last answer
  const prev = lastAssistant.agent;
  const candidateOrder =
    prev === 'dsh'
      ? ['kimi', 'glm', 'qwen']
      : prev === 'kimi'
      ? ['dsh', 'glm', 'qwen']
      : prev === 'glm'
      ? ['dsh', 'kimi', 'qwen']
      : ['dsh', 'kimi', 'glm'];

  const reviewerId = candidateOrder.find((id) => Boolean(readCredentialKey(API_PROVIDERS[id].keyName))) || 'dsh';
  const snippet = lastAssistant.body.slice(0, 2200);
  const critiquePrompt = `以下是「${lastAssistant.label}」刚产出的方案/草稿，请你作为异构红队独立审一次（只跑一轮，严禁客套）：\n1) 列出最多 3 个最致命的漏洞、遗漏或执行风险；\n2) 给出直接可改的具体修正动作。\n\n---\n${snippet}`;

  return dispatchTurn({ roomId: rid, target: reviewerId, prompt: critiquePrompt, redTeam: true });
}

export function exportOrcaTask(roomId, extraGoal = '') {
  const paths = requireWorkspace();
  const st = getDispatchState(roomId);
  if (!st.available) throw new Error(st.reason);
  const rid = st.activeRoomId;
  const r = st.activeRoom;
  const outPath = path.join(paths.roomsRoot, rid, 'ORCA_TASK.md');
  const recentDeliverables = (r.deliverables || []).map((d) => `- \`${d.path}\``).join('\n') || '- 无';

  const md = [
    `# Orca 工程交接任务书：${r.title}`,
    '',
    `> 来源工作台房间：\`${r.roomDir}\`｜生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '## 1. 目标与背景共识（来自 SUMMARY.md）',
    r.summaryMd.trim(),
    extraGoal ? `\n### 补充要求\n${extraGoal}` : '',
    '',
    '## 2. 已有原型 / 交付件参考',
    recentDeliverables,
    '',
    '## 3. 执行与安全约束',
    '- 必须在独立 Orca Worktree 分支改动，不直接覆盖主分支未提交文件。',
    '- 改数据库前先快照（`node ops/snap.mjs`），禁止 `cp` 复制 SQLite。',
    '- 完成后跑完单测/烟雾测试，再向主控汇报验收。',
    '',
  ].join('\n');

  fs.writeFileSync(outPath, md, 'utf8');
  return outPath;
}

export function saveDeliverableToApps(roomId, fileName) {
  const paths = requireWorkspace();
  const src = path.join(paths.roomsRoot, roomId, 'deliverables', path.basename(fileName));
  if (!fs.existsSync(src)) {
    throw new Error(`找不到交付件：${fileName}`);
  }
  const appName = safeSlug(path.basename(fileName, path.extname(fileName)), 'mini-app');
  const destDir = path.join(paths.appsDir, appName);
  ensureDir(destDir);
  const destPath = path.join(destDir, 'index.html');
  fs.copyFileSync(src, destPath);
  return { destPath, appName };
}

export async function openDeliverableInBrowser(roomId, fileName) {
  const paths = requireWorkspace();
  const src = path.join(paths.roomsRoot, roomId, 'deliverables', path.basename(fileName));
  if (!fs.existsSync(src)) {
    throw new Error(`找不到交付件：${fileName}`);
  }
  const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  await execFileAsync(opener, [path.resolve(src)], { windowsHide: true });
  return { openedWith: 'default', path: src };
}

export function archiveRoomToKbRaw(roomId) {
  const paths = requireWorkspace();
  const st = getDispatchState(roomId);
  if (!st.available) throw new Error(st.reason);
  const r = st.activeRoom;
  ensureDir(paths.rawKbDir);
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const outFile = path.join(paths.rawKbDir, `派单归档-${ymd}-${safeSlug(r.title, r.id)}.md`);
  const content = [
    `# 派单归档：${r.title}`,
    '',
    `- 归档时间：${d.toISOString()}`,
    `- 来源总线房间：\`${r.roomDir}\``,
    '',
    '## 共识摘要',
    r.summaryMd,
    '',
    '## 最近产出记录',
    ...(r.turns || []).slice(-4).map((t) => `### ${t.label} (${t.file})\n${t.body}\n`),
  ].join('\n');
  fs.writeFileSync(outFile, content, 'utf8');
  return outFile;
}
