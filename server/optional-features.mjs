/**
 * Study Studio — Optional local feature loader.
 *
 * The core learning service (courses, BKT/FSRS, notes, turns, council, local
 * web bridge) must start even when the optional dispatch, telemetry and voice
 * packages are not installed or not enabled. This module is the only place
 * that knows where those implementations live; callers must gate on the
 * existing `capabilities` payload before invoking it.
 *
 * The packages are plain local ESM folders under `extensions/` — there is no
 * package registry lookup, no install hook and no network download.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const FEATURES = Object.freeze({
  dispatch: {
    label: '文件总线派单',
    entry: new URL('../extensions/study-dispatch/index.mjs', import.meta.url),
  },
  telemetry: {
    label: '本机遥测',
    entry: new URL('../extensions/study-telemetry/index.mjs', import.meta.url),
  },
  voice: {
    label: '服务端语音',
    entry: new URL('../extensions/study-voice/index.mjs', import.meta.url),
  },
});

const loaded = new Map();

export function getOptionalFeature(name) {
  return FEATURES[name] || null;
}

export function isOptionalFeaturePresent(name) {
  const feature = FEATURES[name];
  return Boolean(feature && fs.existsSync(fileURLToPath(feature.entry)));
}

/**
 * Load an optional implementation on first use. Missing files or import
 * failures become a typed error so a gated tool can return a readable message
 * instead of crashing the server at startup.
 */
export async function loadOptionalFeature(name) {
  const feature = FEATURES[name];
  if (!feature) {
    const err = new Error(`未知的可选扩展：${name}`);
    err.code = 'OPTIONAL_FEATURE_UNKNOWN';
    throw err;
  }
  if (loaded.has(name)) return loaded.get(name);

  const entryPath = fileURLToPath(feature.entry);
  if (!fs.existsSync(entryPath)) {
    const err = new Error(
      `可选扩展「${feature.label}」未安装：缺少 ${entryPath}。核心文本学习功能不受影响。`
    );
    err.code = 'OPTIONAL_FEATURE_UNAVAILABLE';
    throw err;
  }

  const pending = import(feature.entry.href).catch((cause) => {
    loaded.delete(name);
    const err = new Error(
      `可选扩展「${feature.label}」加载失败：${cause?.message || cause}`
    );
    err.code = 'OPTIONAL_FEATURE_UNAVAILABLE';
    err.cause = cause;
    throw err;
  });
  loaded.set(name, pending);
  return pending;
}
