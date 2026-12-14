/**
 * Study Studio — Live Orca Fleet & Multi-Model Quota Telemetry Collector
 *
 * Security & Reliability Guarantees:
 * - Invokes orca.exe directly via execFile (no shell, windowsHide: true, strict timeout).
 * - Credentials from environment variables are read strictly in-memory for read-only
 *   balance endpoints and NEVER returned, logged, or serialized into telemetry payloads.
 * - All external probes run in parallel with TTL caching + in-flight deduplication so the
 *   UI remains snappy and never blocks study interactions.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 45_000;
const ORCA_TIMEOUT_MS = 10_000;
const HTTP_TIMEOUT_MS = 4_500;

// Approximate CNY / 1M tokens blended rates for local router.py cost estimation
const RATE_CNY_PER_M = {
  'qwen-plus': 2.0,
  'qwen-max': 12.0,
  'glm-4.5-air': 1.5,
  'glm-4.6': 8.0,
  'kimi-k3': 10.0,
  'deepseek-chat': 2.0,
  'deepseek-reasoner': 6.0,
};

let cachedSnapshot = null;
let cachedAt = 0;
let inflight = null;

/**
 * Optional workspace root for local run ledgers and tool shims. Only an
 * explicit, already-expanded STUDY_WORKSPACE is accepted; without it the
 * telemetry collector never touches a workspace directory.
 */
export function resolveTelemetryWorkspace(env = process.env) {
  const raw = String(env?.STUDY_WORKSPACE || '').trim();
  if (!raw || raw.includes('${') || raw.includes('}')) return null;
  return path.resolve(raw);
}

export function resolveTelemetryRunsDir(env = process.env) {
  const workspace = resolveTelemetryWorkspace(env);
  return workspace ? path.join(workspace, 'runs') : null;
}

function resolveOrcaExecutable() {
  const candidates = [
    process.env.ORCA_EXE,
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Fallback: inspect STUDY_WORKSPACE/tools/bin/orca.cmd when explicitly configured.
  const workspace = resolveTelemetryWorkspace();
  const cmdShim = workspace ? path.join(workspace, 'tools', 'bin', 'orca.cmd') : null;
  if (cmdShim && fs.existsSync(cmdShim)) {
    try {
      const txt = fs.readFileSync(cmdShim, 'utf8');
      const m = txt.match(/"([^"]+orca\.exe)"/i);
      if (m && fs.existsSync(m[1])) return m[1];
    } catch (_) {}
  }
  return null;
}

async function runOrcaJson(orcaExe, args) {
  if (!orcaExe) {
    return { ok: false, error: '未检测到本地 orca.exe' };
  }
  try {
    const { stdout } = await execFileAsync(orcaExe, args, {
      timeout: ORCA_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || '').trim());
    if (parsed && parsed.ok === false) {
      return { ok: false, error: parsed.error || 'Orca 返回失败' };
    }
    return { ok: true, data: parsed?.result ?? parsed };
  } catch (err) {
    const raw = String(err?.stdout || '').trim();
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.ok && parsed?.result) return { ok: true, data: parsed.result };
      } catch (_) {}
    }
    const msg = err?.killed
      ? 'Orca 查询超时'
      : (err?.stderr || err?.message || 'Orca 未运行').toString().trim().slice(0, 140);
    return { ok: false, error: msg };
  }
}

function readCredentialKeys() {
  const { DASHSCOPE_API_KEY, GLM_API_KEY, MOONSHOT_API_KEY, DEEPSEEK_API_KEY } = process.env;
  return { DASHSCOPE_API_KEY, GLM_API_KEY, MOONSHOT_API_KEY, DEEPSEEK_API_KEY };
}

function sanitizeError(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function cleanSnippet(text, maxLen = 140) {
  if (!text) return '';
  const flat = String(text)
    .replace(/4\/0[A-Za-z0-9_-]{12,}/g, '[OAuth码已脱敏]')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '[密钥已脱敏]')
    .replace(/ya29\.[A-Za-z0-9._-]{12,}/g, '[令牌已脱敏]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > maxLen ? flat.slice(0, maxLen) + '…' : flat;
}

function pickAgentTitle(primary) {
  const candidates = [primary.taskTitle, primary.conversationName, primary.prompt];
  for (const c of candidates) {
    if (!c) continue;
    const s = String(c).trim();
    if (/^(4\/0[A-Za-z0-9_-]{10,}|ya29\.|sk-)/.test(s)) continue;
    return cleanSnippet(s, 72);
  }
  return '';
}

function stripBranchPrefix(branch) {
  if (!branch) return '';
  return String(branch).replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/origin\//, '');
}

function classifyWorktree(wt) {
  const agents = Array.isArray(wt.agents) ? wt.agents : [];
  const primary = agents[0] || null;
  const agentState = String(primary?.state || primary?.mainAgent?.state || '').toLowerCase();
  const outcome = String(primary?.mainAgent?.outcome || '').toLowerCase();
  const wtStatus = String(wt.status || '').toLowerCase();
  const liveTerms = Number(wt.liveTerminalCount || 0);

  const isRunning =
    ['running', 'working', 'busy', 'streaming', 'thinking', 'active'].includes(agentState) ||
    ['running', 'working', 'active'].includes(wtStatus) ||
    liveTerms > 0;

  let badge = 'idle';
  let badgeLabel = '空闲';
  if (isRunning) {
    badge = 'running';
    badgeLabel = primary?.toolName ? `运行中 · ${primary.toolName}` : '运行中';
  } else if (wt.unread) {
    badge = 'unread';
    badgeLabel = '待审阅';
  } else if (agentState === 'error' || outcome === 'error' || outcome === 'failed') {
    badge = 'error';
    badgeLabel = '异常';
  } else if (agentState === 'done' && outcome === 'success') {
    badge = 'done';
    badgeLabel = '已完成';
  } else if (agents.length > 0) {
    badge = 'idle';
    badgeLabel = agentState || '就绪';
  } else {
    badge = 'idle';
    badgeLabel = '无代理';
  }

  return {
    id: wt.worktreeId || wt.id || wt.path,
    name: wt.displayName || path.basename(wt.path || '') || '未命名',
    repo: wt.repo || '',
    branch: stripBranchPrefix(wt.branch),
    path: wt.path || '',
    workspaceStatus: wt.workspaceStatus || '',
    badge,
    badgeLabel,
    isRunning,
    unread: Boolean(wt.unread),
    liveTerminalCount: liveTerms,
    lastActivityAt: wt.lastActivityAt || primary?.updatedAt || null,
    parentWorktreeId: wt.parentWorktreeId || null,
    childCount: Array.isArray(wt.childWorktreeIds) ? wt.childWorktreeIds.length : 0,
    agentCount: agents.length,
    primaryAgent: primary
      ? {
          type: primary.agentType || 'agent',
          state: agentState || 'idle',
          outcome: outcome || '',
          toolName: primary.toolName || null,
          title: pickAgentTitle(primary),
          lastMessage: cleanSnippet(primary.lastAssistantMessage || '', 150),
          updatedAt: primary.updatedAt || null,
          sessionId: primary.orcaSessionId || null,
        }
      : null,
  };
}

function summarizeOrca(statusRes, psRes) {
  const online = Boolean(
    (statusRes.ok && (statusRes.data?.runtime?.state === 'ready' || statusRes.data?.app?.state === 'running')) ||
      psRes.ok
  );
  const runtimeState = statusRes.ok ? statusRes.data?.runtime?.state || 'ready' : online ? 'ready' : 'offline';
  const rawList = psRes.ok && Array.isArray(psRes.data?.worktrees) ? psRes.data.worktrees : [];

  const worktrees = rawList
    .filter((w) => !w.isArchived)
    .map(classifyWorktree)
    .sort((a, b) => {
      // Running first, then unread, then most recently active
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      if (a.unread !== b.unread) return a.unread ? -1 : 1;
      return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    });

  const runningCount = worktrees.filter((w) => w.isRunning).length;
  const unreadCount = worktrees.filter((w) => w.unread).length;
  const liveTerminals = worktrees.reduce((sum, w) => sum + (w.liveTerminalCount || 0), 0);

  return {
    online,
    runtimeState,
    error: !online ? sanitizeError(statusRes.error || psRes.error || 'Orca 未启动') : null,
    summary: {
      total: worktrees.length,
      running: runningCount,
      unread: unreadCount,
      liveTerminals,
    },
    worktrees,
  };
}

async function fetchMoonshotBalance(apiKey) {
  if (!apiKey) return null;
  try {
    const resp = await fetch('https://api.moonshot.cn/v1/users/me/balance', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!resp.ok) {
      return { ok: false, error: `HTTP ${resp.status}` };
    }
    const json = await resp.json();
    const bal = json?.data?.available_balance;
    if (typeof bal === 'number') {
      return {
        ok: true,
        balance: Number(bal.toFixed(2)),
        cashBalance: typeof json?.data?.cash_balance === 'number' ? Number(json.data.cash_balance.toFixed(2)) : null,
        voucherBalance:
          typeof json?.data?.voucher_balance === 'number' ? Number(json.data.voucher_balance.toFixed(2)) : null,
      };
    }
    return { ok: false, error: '返回格式异常' };
  } catch (err) {
    return { ok: false, error: sanitizeError(err?.message || '请求超时') };
  }
}

async function fetchDeepSeekBalanceFallback(apiKey) {
  if (!apiKey) return null;
  try {
    const resp = await fetch('https://api.deepseek.com/user/balance', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const json = await resp.json();
    const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : [];
    const cny = infos.find((x) => x.currency === 'CNY') || infos[0];
    if (cny && cny.total_balance != null) {
      return {
        ok: true,
        currency: cny.currency || 'CNY',
        balance: Number(Number(cny.total_balance).toFixed(2)),
      };
    }
    return { ok: false, error: '无余额字段' };
  } catch (err) {
    return { ok: false, error: sanitizeError(err?.message || '请求超时') };
  }
}

export function collectLocalRouterUsage() {
  const runsDir = resolveTelemetryRunsDir();
  const todayPrefix = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC approx)
  const localNow = new Date();
  const localDayStr = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, '0')}-${String(
    localNow.getDate()
  ).padStart(2, '0')}`;
  const compactDay = localDayStr.replace(/-/g, '');

  const byVendor = {
    qwen: { tokens: 0, costCny: 0, calls: 0, lastError: null },
    glm: { tokens: 0, costCny: 0, calls: 0, lastError: null },
    kimi: { tokens: 0, costCny: 0, calls: 0, lastError: null },
    deepseek: { tokens: 0, costCny: 0, calls: 0, lastError: null },
  };
  let totalTodayTokens = 0;
  let totalTodayCostCny = 0;
  let totalTodayCalls = 0;

  try {
    if (!runsDir || !fs.existsSync(runsDir)) {
      return { byVendor, totalTodayTokens, totalTodayCostCny, totalTodayCalls };
    }
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(runsDir, f);
        try {
          const st = fs.statSync(full);
          return { f, full, mtimeMs: st.mtimeMs };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 60);

    const startOfLocalDay = new Date(localNow.getFullYear(), localNow.getMonth(), localNow.getDate()).getTime();

    for (const item of files) {
      if (item.mtimeMs < startOfLocalDay && !item.f.includes(compactDay) && !item.f.includes(todayPrefix)) {
        continue;
      }
      try {
        const data = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        const results = Array.isArray(data)
          ? data
          : Array.isArray(data?.results)
          ? data.results
          : Array.isArray(data?.answers)
          ? data.answers
          : [data];

        for (const r of results) {
          if (!r || typeof r !== 'object') continue;
          const mName = String(r.name || r.model || '').toLowerCase();
          let vendor = null;
          if (mName.includes('qwen')) vendor = 'qwen';
          else if (mName.includes('glm')) vendor = 'glm';
          else if (mName.includes('kimi') || mName.includes('moonshot')) vendor = 'kimi';
          else if (mName.includes('deepseek')) vendor = 'deepseek';
          if (!vendor) continue;

          const tok = Number(r.tokens || r.usage?.total_tokens || 0);
          const rate = RATE_CNY_PER_M[mName] || (vendor === 'qwen' ? 6 : vendor === 'glm' ? 6 : 8);
          const cost = (tok / 1_000_000) * rate;
          byVendor[vendor].tokens += tok;
          byVendor[vendor].costCny += cost;
          byVendor[vendor].calls += 1;
          if (r.ok === false && r.error && !byVendor[vendor].lastError) {
            byVendor[vendor].lastError = sanitizeError(r.error);
          }
          totalTodayTokens += tok;
          totalTodayCostCny += cost;
          totalTodayCalls += 1;
        }
      } catch (_) {}
    }
  } catch (_) {}

  for (const v of Object.values(byVendor)) {
    v.costCny = Number(v.costCny.toFixed(3));
  }
  return {
    byVendor,
    totalTodayTokens,
    totalTodayCostCny: Number(totalTodayCostCny.toFixed(3)),
    totalTodayCalls,
  };
}

function pickPercentBucket(entry) {
  if (!entry) return null;
  for (const key of ['session', 'weekly', 'monthly']) {
    const b = entry[key];
    if (b && typeof b.usedPercent === 'number') {
      const isShort = key === 'session';
      return {
        window: isShort ? '5h窗口' : key === 'weekly' ? '周额度' : '月额度',
        usedPercent: Math.round(b.usedPercent),
        resetText: b.resetDescription || (b.resetsAt ? formatResetTime(b.resetsAt, isShort) : ''),
      };
    }
  }
  if (Array.isArray(entry.buckets) && entry.buckets.length > 0) {
    const b = entry.buckets.find((x) => typeof x?.usedPercent === 'number');
    if (b) {
      return {
        window: b.name || '配额',
        usedPercent: Math.round(b.usedPercent),
        resetText: b.resetDescription || (b.resetsAt ? formatResetTime(b.resetsAt, false) : ''),
      };
    }
  }
  return null;
}

function formatResetTime(ms, isShort = false) {
  try {
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return '';
    const diffHours = (d.getTime() - Date.now()) / 3_600_000;
    if (isShort || (diffHours > -1 && diffHours < 24)) {
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  } catch (_) {
    return '';
  }
}

function buildQuotaCards(acctRes, keys, moonshotBal, dsFallbackBal, localUsage) {
  const rl = acctRes.ok ? acctRes.data?.rateLimits || {} : {};
  const cards = [];

  // 1. Antigravity
  const ag = rl.antigravity;
  const agBucket = pickPercentBucket(ag);
  if (agBucket) {
    const remain = Math.max(0, 100 - agBucket.usedPercent);
    cards.push({
      id: 'antigravity',
      icon: '⚡',
      label: 'Antigravity',
      kind: 'percent',
      usedPercent: agBucket.usedPercent,
      barPercent: remain,
      valueText: `余 ${remain}%`,
      subText: agBucket.resetText || agBucket.window,
      status: agBucket.usedPercent >= 85 ? 'danger' : agBucket.usedPercent >= 70 ? 'warn' : 'ok',
      source: 'Orca · agy /usage',
      detail: `${agBucket.window} 已用 ${agBucket.usedPercent}%（剩余 ${remain}%${agBucket.resetText ? `，${agBucket.resetText}重置` : ''}）`,
    });
  } else {
    cards.push({
      id: 'antigravity',
      icon: '⚡',
      label: 'Antigravity',
      kind: 'status',
      usedPercent: null,
      valueText: acctRes.ok ? '配额待连' : 'Orca离线',
      subText: 'agy /usage',
      status: 'muted',
      source: 'Orca · agy /usage',
      detail: sanitizeError(ag?.error || '当前无法拉取云端配额摘要（可能是代理/网络超时），不影响本地对话使用'),
    });
  }

  // 2. DeepSeek (Orca rateLimits preferred, direct API fallback)
  const ds = rl.deepseek;
  const dsEntry = ds?.prepaidBalance?.entries?.[0];
  if (ds?.status === 'ok' && dsEntry && typeof dsEntry.total === 'number') {
    const bal = Number(dsEntry.total.toFixed(2));
    cards.push({
      id: 'deepseek',
      icon: '🐋',
      label: 'DeepSeek',
      kind: 'balance',
      balance: bal,
      currency: dsEntry.currencyCode || 'CNY',
      valueText: `¥${bal.toFixed(2)}`,
      subText: 'Orca 实测',
      status: bal < 5 ? 'danger' : bal < 15 ? 'warn' : 'ok',
      source: 'Orca rateLimits',
      detail: `预付余额 ¥${bal.toFixed(2)}（充值 ¥${Number(dsEntry.toppedUp || 0).toFixed(2)}，赠送 ¥${Number(dsEntry.granted || 0).toFixed(2)}）`,
    });
  } else if (dsFallbackBal?.ok) {
    const bal = dsFallbackBal.balance;
    cards.push({
      id: 'deepseek',
      icon: '🐋',
      label: 'DeepSeek',
      kind: 'balance',
      balance: bal,
      currency: dsFallbackBal.currency || 'CNY',
      valueText: `¥${bal.toFixed(2)}`,
      subText: '官方 API',
      status: bal < 5 ? 'danger' : bal < 15 ? 'warn' : 'ok',
      source: 'DeepSeek 官方余额接口',
      detail: `实时账户余额 ¥${bal.toFixed(2)}`,
    });
  }

  // 3. Cursor (Orca rateLimits)
  const cur = rl.cursor;
  const curBucket = pickPercentBucket(cur);
  if (cur?.status === 'ok' && curBucket) {
    cards.push({
      id: 'cursor',
      icon: '🖱️',
      label: 'Cursor',
      kind: 'percent',
      usedPercent: curBucket.usedPercent,
      valueText: `已用 ${curBucket.usedPercent}%`,
      subText: curBucket.resetText ? `${curBucket.resetText}重置` : cur.planType || 'free',
      status: curBucket.usedPercent >= 90 ? 'danger' : curBucket.usedPercent >= 75 ? 'warn' : 'ok',
      source: 'Orca rateLimits',
      detail: `计划：${cur.planType || 'free'}｜${curBucket.window}已用 ${curBucket.usedPercent}%${curBucket.resetText ? `，${curBucket.resetText}重置` : ''}`,
    });
  }

  // 4. Kimi / Moonshot (Official balance API preferred)
  if (moonshotBal?.ok) {
    const bal = moonshotBal.balance;
    cards.push({
      id: 'kimi',
      icon: '🌙',
      label: 'Kimi',
      kind: 'balance',
      balance: bal,
      currency: 'CNY',
      valueText: `¥${bal.toFixed(2)}`,
      subText: '官方余额',
      status: bal < 5 ? 'danger' : bal < 15 ? 'warn' : 'ok',
      source: 'Moonshot 官方余额接口',
      detail: `可用余额 ¥${bal.toFixed(2)}${moonshotBal.cashBalance != null ? `（现金 ¥${moonshotBal.cashBalance.toFixed(2)} / 代金券 ¥${(moonshotBal.voucherBalance || 0).toFixed(2)}）` : ''}`,
    });
  } else if (keys.MOONSHOT_API_KEY) {
    const u = localUsage.byVendor.kimi;
    cards.push({
      id: 'kimi',
      icon: '🌙',
      label: 'Kimi',
      kind: 'usage',
      usedPercent: null,
      valueText: u.tokens > 0 ? `今日 ¥${u.costCny.toFixed(2)}` : 'API 就绪',
      subText: u.tokens > 0 ? `${Math.round(u.tokens / 100) / 10}k tok` : '余额未通',
      status: 'muted',
      source: 'router.py 本地记账',
      detail: moonshotBal?.error ? `官方余额接口暂不可用：${moonshotBal.error}` : '已配置 MOONSHOT_API_KEY',
    });
  }

  // 5. Qwen (DashScope — local router usage ledger + key check)
  if (keys.DASHSCOPE_API_KEY || localUsage.byVendor.qwen.calls > 0) {
    const u = localUsage.byVendor.qwen;
    const tokLabel = u.tokens >= 1000 ? `${(u.tokens / 1000).toFixed(1)}k tok` : `${u.tokens} tok`;
    cards.push({
      id: 'qwen',
      icon: '🧠',
      label: 'Qwen',
      kind: 'usage',
      usedPercent: Math.min(100, Math.round((u.costCny / 10) * 100)),
      valueText: u.calls > 0 ? `今日 ¥${u.costCny.toFixed(2)}` : 'API 就绪',
      subText: u.calls > 0 ? tokLabel : '按量计费',
      status: u.lastError ? 'warn' : 'ok',
      source: 'DashScope · 本地记账',
      detail: u.calls > 0
        ? `今日调用 ${u.calls} 次，消耗 ${tokLabel}，估算 ¥${u.costCny.toFixed(3)}${u.lastError ? `（最近错误：${u.lastError}）` : ''}`
        : '已配置 DASHSCOPE_API_KEY（DashScope 个人 Key 无公开余额接口，按本地调用实时记账）',
    });
  }

  // 6. GLM / ZCode
  if (keys.GLM_API_KEY || rl.zcodePlanApiKeyConfigured || localUsage.byVendor.glm.calls > 0) {
    const u = localUsage.byVendor.glm;
    const tokLabel = u.tokens >= 1000 ? `${(u.tokens / 1000).toFixed(1)}k tok` : `${u.tokens} tok`;
    cards.push({
      id: 'glm',
      icon: '💎',
      label: 'GLM / ZCode',
      kind: 'usage',
      usedPercent: Math.min(100, Math.round((u.costCny / 10) * 100)),
      valueText: u.calls > 0 ? `今日 ¥${u.costCny.toFixed(2)}` : '按量 API',
      subText: u.calls > 0 ? tokLabel : '无包月计划',
      status: u.lastError ? 'warn' : 'ok',
      source: 'Orca + 本地记账',
      detail:
        u.calls > 0
          ? `今日调用 ${u.calls} 次，消耗 ${tokLabel}，估算 ¥${u.costCny.toFixed(3)}`
          : '已配置 GLM_API_KEY（当前为按量计费账号，非 Coding Plan 包月，按本地调用记账）',
    });
  }

  // 7. Dynamic extra providers from Orca rateLimits (Claude / Codex / Copilot / Grok / MiniMax / OpenCodeGo)
  const extraProviders = [
    { key: 'claude', icon: '🟠', label: 'Claude' },
    { key: 'codex', icon: '🟢', label: 'Codex' },
    { key: 'copilot', icon: '🐙', label: 'Copilot' },
    { key: 'grok', icon: '✖️', label: 'Grok' },
    { key: 'minimax', icon: '🔷', label: 'MiniMax' },
    { key: 'opencodeGo', icon: '🧩', label: 'OpenCode' },
  ];
  for (const ep of extraProviders) {
    const item = rl[ep.key];
    if (!item || item.status !== 'ok') continue;
    const b = pickPercentBucket(item);
    if (b) {
      cards.push({
        id: ep.key,
        icon: ep.icon,
        label: ep.label,
        kind: 'percent',
        usedPercent: b.usedPercent,
        valueText: `已用 ${b.usedPercent}%`,
        subText: b.resetText || b.window,
        status: b.usedPercent >= 90 ? 'danger' : b.usedPercent >= 75 ? 'warn' : 'ok',
        source: 'Orca rateLimits',
        detail: `${b.window} 已用 ${b.usedPercent}%${b.resetText ? `（${b.resetText}重置）` : ''}`,
      });
    }
  }

  return cards;
}

export function getCachedTelemetry() {
  return cachedSnapshot;
}

export async function collectTelemetry({ force = false } = {}) {
  if (process.env.STUDY_ENABLE_TELEMETRY !== '1') throw new Error('Telemetry disabled');
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAt < CACHE_TTL_MS) {
    return { ...cachedSnapshot, fromCache: true };
  }
  if (inflight) return inflight;

  inflight = (async () => {
    const orcaExe = resolveOrcaExecutable();
    const keys = readCredentialKeys();
    const localUsage = collectLocalRouterUsage();

    const [statusRes, psRes, acctRes, moonshotBal] = await Promise.all([
      runOrcaJson(orcaExe, ['status', '--json']),
      runOrcaJson(orcaExe, ['worktree', 'ps', '--limit', '12', '--json']),
      runOrcaJson(orcaExe, ['account', 'list', '--json']),
      fetchMoonshotBalance(keys.MOONSHOT_API_KEY),
    ]);

    // Only call DeepSeek balance directly if Orca did not already return it
    let dsFallbackBal = null;
    const hasOrcaDs = acctRes.ok && acctRes.data?.rateLimits?.deepseek?.status === 'ok';
    if (!hasOrcaDs && keys.DEEPSEEK_API_KEY) {
      dsFallbackBal = await fetchDeepSeekBalanceFallback(keys.DEEPSEEK_API_KEY);
    }

    const orca = summarizeOrca(statusRes, psRes);
    const quotas = buildQuotaCards(acctRes, keys, moonshotBal, dsFallbackBal, localUsage);

    const snapshot = {
      checkedAt: new Date().toISOString(),
      orca,
      quotas,
      todaySpend: {
        tokens: localUsage.totalTodayTokens,
        costCny: localUsage.totalTodayCostCny,
        calls: localUsage.totalTodayCalls,
      },
      fromCache: false,
    };

    cachedSnapshot = snapshot;
    cachedAt = Date.now();
    return snapshot;
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}
