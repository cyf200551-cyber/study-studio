/**
 * Study Studio — Explicit model routing registry.
 *
 * The workbench never dials a model on its own. It publishes a small,
 * secret-free route registry so the host UI can choose a route explicitly,
 * and so prepareTurn/submitTurn can stamp the chosen route onto a turn.
 *
 * Built-in routes are available only when their credential environment
 * variable is present. The `host` route is always available and means
 * "let the current MCP host model handle this turn".
 */

const BUILTIN_ROUTES = [
  {
    id: 'host',
    label: '宿主模型',
    icon: '🏠',
    kind: 'host',
    model: '当前 MCP 宿主模型',
    description: '由当前 Antigravity / Claude Code / Codex 等宿主直接完成，不额外发起网络请求。',
    systemHint: '你正在通过 Study Studio 工作台授课。结论先行，一次只讲一个点，讲完立刻出检验题。',
  },
  {
    id: 'dsh',
    label: 'DeepSeek / DSH',
    icon: '🐋',
    kind: 'api',
    model: 'deepseek-chat',
    credentialEnv: 'DEEPSEEK_API_KEY',
    description: '高性价比执行与讲解路由。',
    systemHint: '你是 Study Studio 的高性价比执行导师。直接给结果、给结构、给可落地步骤，禁止空话套话。',
  },
  {
    id: 'qwen',
    label: 'Qwen 千问',
    icon: '🧠',
    kind: 'api',
    model: 'qwen-plus',
    credentialEnv: 'DASHSCOPE_API_KEY',
    description: '中文长文与口语化讲解路由。',
    systemHint: '你是 Study Studio 的中文讲解导师。用大白话讲清一个因果，再给一道可验证的题。',
  },
  {
    id: 'glm',
    label: 'GLM 智谱',
    icon: '💎',
    kind: 'api',
    model: 'glm-4.6',
    credentialEnv: 'GLM_API_KEY',
    description: '结构化审阅与边界条件路由。',
    systemHint: '你是 Study Studio 的结构化审阅导师。条目清晰，直接指出漏洞或给出可执行检查表。',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    icon: '🌙',
    kind: 'api',
    model: 'kimi-k3',
    credentialEnv: 'MOONSHOT_API_KEY',
    description: '反例、红队与长上下文审阅路由。',
    systemHint: '你是 Study Studio 的反例审阅导师。直指盲区，给最小反例和替代方案，不说客套话。',
  },
];

const ROUTE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,79}$/;

function cleanString(value, max = 160) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function normalizeCustomRoute(raw, env) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanString(raw.id, 32).toLowerCase();
  if (!ROUTE_ID_RE.test(id)) return null;
  if (BUILTIN_ROUTES.some((route) => route.id === id)) return null;

  const label = cleanString(raw.label || raw.name || id, 80) || id;
  const kind = raw.kind === 'local' ? 'local' : raw.kind === 'host' ? 'host' : 'api';
  const model = cleanString(raw.model || 'custom', 120);
  const credentialEnv =
    raw.credentialEnv || raw.apiKeyEnv
      ? cleanString(raw.credentialEnv || raw.apiKeyEnv, 80).toUpperCase()
      : '';
  if (credentialEnv && !ENV_NAME_RE.test(credentialEnv)) return null;

  let available = false;
  let unavailableReason = '';
  if (kind === 'host') {
    available = true;
  } else if (kind === 'local') {
    available = Boolean(cleanString(raw.baseUrl, 500));
    if (!available) unavailableReason = '本地路由缺少 baseUrl';
  } else if (!credentialEnv) {
    unavailableReason = '自定义 API 路由缺少 credentialEnv';
  } else if (!env[credentialEnv]?.trim()) {
    unavailableReason = `未设置 ${credentialEnv}`;
  } else {
    available = true;
  }

  return {
    id,
    label,
    icon: cleanString(raw.icon || '🧩', 8) || '🧩',
    kind,
    model,
    credentialEnv: credentialEnv || null,
    description: cleanString(raw.description || '通过 STUDY_MODEL_ROUTES 配置的自定义路由。', 240),
    systemHint: cleanString(raw.systemHint || '你是 Study Studio 的导师，按四段式教学法带学。', 500),
    custom: true,
    available,
    unavailableReason,
  };
}

function parseCustomRoutes(env) {
  const raw = env.STUDY_MODEL_ROUTES;
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => normalizeCustomRoute(item, env))
    .filter(Boolean);
}

/**
 * Return a fresh, secret-free route registry. Never include credential values.
 */
export function resolveModelRoutes(env = process.env) {
  const builtins = BUILTIN_ROUTES.map((route) => {
    const available = route.kind === 'host' || Boolean(env[route.credentialEnv]?.trim());
    return {
      ...route,
      custom: false,
      available,
      unavailableReason: available
        ? ''
        : route.credentialEnv
        ? `未设置 ${route.credentialEnv}`
        : '',
    };
  });
  return [...builtins, ...parseCustomRoutes(env)];
}

export function getModelRoute(routeId, env = process.env) {
  const routes = resolveModelRoutes(env);
  return routes.find((route) => route.id === routeId) || null;
}

/**
 * Resolve the route chosen for a turn. Explicit routeId always wins; otherwise
 * the persisted top-bar selection is used; otherwise the host route.
 */
export function selectModelRoute({ routeId, selectedRouteId } = {}, routes) {
  const chosenId = cleanString(routeId || selectedRouteId || 'host', 32) || 'host';
  const route = routes.find((item) => item.id === chosenId);
  if (!route) {
    const error = new Error(`未知模型路由：${chosenId}`);
    error.code = 'MODEL_ROUTE_UNKNOWN';
    throw error;
  }
  if (!route.available) {
    const error = new Error(
      `模型路由「${route.label}」未配置凭据${route.unavailableReason ? `（${route.unavailableReason}）` : ''}`
    );
    error.code = 'MODEL_ROUTE_UNAVAILABLE';
    throw error;
  }
  return route;
}

export function publicRoute(route) {
  return {
    id: route.id,
    label: route.label,
    icon: route.icon,
    kind: route.kind,
    model: route.model,
    description: route.description,
    credentialEnv: route.credentialEnv || null,
    custom: Boolean(route.custom),
    available: Boolean(route.available),
    unavailableReason: route.unavailableReason || '',
  };
}
