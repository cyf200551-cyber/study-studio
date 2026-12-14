/**
 * Study Studio — optional shared skills/KB/MCP hub loader.
 *
 * The hub is never bundled with the app. An explicit STUDY_SHARED_HUB_URL
 * points at a local ES module that exposes auditSharedHub() and
 * syncSharedHub(). Both module exports are validated before any action runs.
 * Unresolved template values are rejected so they can never become a literal
 * directory or URL.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Resolve STUDY_SHARED_HUB_URL to an importable specifier.
 * Accepts a file:// URL or a local absolute/relative path. Plain http(s)
 * URLs are deliberately not imported as executable code.
 *
 * @returns {string|null} import specifier, or null when unset/unresolved
 */
export function resolveSharedHubModuleUrl(env = process.env) {
  const raw = String(env?.STUDY_SHARED_HUB_URL || '').trim();
  if (!raw || raw.includes('${') || raw.includes('}')) return null;
  if (/^file:/i.test(raw)) return raw;
  if (/^https?:/i.test(raw)) {
    throw new Error('共享中心模块仅支持 file:// URL 或本地绝对路径，不支持 http(s) URL。');
  }
  // A Windows drive path (C:\...) is local, not a URL scheme.
  if (/^[a-zA-Z]:[\\/]/.test(raw)) return pathToFileURL(path.resolve(raw)).href;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw;
  return pathToFileURL(path.resolve(raw)).href;
}

/**
 * Load the explicitly configured hub module. Missing config, import failures
 * and a wrong export shape all produce a readable error for the caller.
 */
export async function loadSharedHub({ env = process.env, cacheBust = Date.now() } = {}) {
  const url = resolveSharedHubModuleUrl(env);
  if (!url) {
    throw new Error(
      '共享中心未配置：请显式设置 STUDY_SHARED_HUB_URL 为共享模块的 file:// URL 或本地绝对路径。'
    );
  }

  let mod;
  try {
    const separator = url.includes('?') ? '&' : '?';
    mod = await import(`${url}${separator}t=${cacheBust}`);
  } catch (error) {
    throw new Error(`共享中心模块加载失败（${url}）：${error?.message || error}`);
  }

  if (typeof mod.auditSharedHub !== 'function' || typeof mod.syncSharedHub !== 'function') {
    throw new Error('共享中心模块必须导出 auditSharedHub() 和 syncSharedHub()。');
  }
  return mod;
}
