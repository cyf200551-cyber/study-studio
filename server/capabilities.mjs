/**
 * Study Studio — Optional capability gates.
 *
 * Core learning persistence, explicit model routing, turn handoff and the
 * four-wolf council are always available. Integrations that touch local
 * accounts, external models/voice vendors, file buses or shared hubs are
 * opt-in and report a concrete reason when disabled so the UI can hide them.
 */

import { resolveModelRoutes } from './model-routes.mjs';

function isOn(value) {
  if (value === undefined || value === null || value === '') return false;
  return !['0', 'false', 'off', 'no'].includes(String(value).trim().toLowerCase());
}

function cap(enabled, reason) {
  return { enabled: Boolean(enabled), reason: enabled ? '' : reason };
}

export function computeCapabilities(env = process.env, routes = resolveModelRoutes(env)) {
  const hasKey = (name) => Boolean(env[name]?.trim());
  const dashscope = hasKey('DASHSCOPE_API_KEY');
  const workspace = Boolean(env.STUDY_WORKSPACE?.trim());
  const hubUrl = Boolean(env.STUDY_SHARED_HUB_URL?.trim());

  // Voice is opt-out only when a DashScope key is actually configured. Without
  // a key it is unavailable and the UI never offers a microphone button.
  const voiceEnabled = dashscope && env.STUDY_ENABLE_VOICE !== '0';
  const interviewEnabled = voiceEnabled && env.STUDY_ENABLE_INTERVIEW !== '0';
  const councilEnabled = env.STUDY_ENABLE_COUNCIL !== '0';

  const availableRoutes = routes.filter((route) => route.available);
  return {
    core: cap(true, ''),
    turns: cap(true, ''),
    modelRouting: cap(true, ''),
    council: cap(
      councilEnabled,
      'STUDY_ENABLE_COUNCIL=0 已关闭四狼教子会诊'
    ),
    telemetry: cap(
      isOn(env.STUDY_ENABLE_TELEMETRY),
      '可选：设置 STUDY_ENABLE_TELEMETRY=1 后才查询本机 Orca 与模型余额'
    ),
    dshImport: cap(
      isOn(env.STUDY_ENABLE_DSH_IMPORT) || Boolean(env.STUDY_DSH_STATE?.trim()),
      '可选：设置 STUDY_ENABLE_DSH_IMPORT=1 或 STUDY_DSH_STATE 后才允许导入 DSH 进度'
    ),
    dispatch: cap(
      isOn(env.STUDY_ENABLE_DISPATCH) && workspace,
      !isOn(env.STUDY_ENABLE_DISPATCH)
        ? '可选：设置 STUDY_ENABLE_DISPATCH=1 后才启用文件总线派单'
        : '可选：派单还需要设置 STUDY_WORKSPACE'
    ),
    hub: cap(
      isOn(env.STUDY_ENABLE_HUB) && hubUrl,
      !isOn(env.STUDY_ENABLE_HUB)
        ? '可选：设置 STUDY_ENABLE_HUB=1 后才启用共享中心'
        : '可选：共享中心还需要设置 STUDY_SHARED_HUB_URL 指向本地共享模块'
    ),
    voice: cap(
      voiceEnabled,
      dashscope
        ? 'STUDY_ENABLE_VOICE=0 已关闭服务端语音'
        : '可选：未配置 DASHSCOPE_API_KEY，服务端听写/合成不可用'
    ),
    interview: cap(
      interviewEnabled,
      dashscope
        ? 'STUDY_ENABLE_INTERVIEW=0 已关闭全双工电话面试'
        : '可选：未配置 DASHSCOPE_API_KEY，电话面试不可用'
    ),
    // Browser speechSynthesis needs no vendor key and runs on the local device.
    localSpeech: cap(true, ''),
    routes: {
      enabled: true,
      total: routes.length,
      available: availableRoutes.length,
      multiModel: availableRoutes.length > 1,
    },
  };
}

export function capabilityError(capabilities, name, actionLabel) {
  const gate = capabilities?.[name];
  if (gate?.enabled) return null;
  const reason = gate?.reason || `${name} 能力未启用`;
  return {
    isError: true,
    content: [{ type: 'text', text: `${actionLabel || name}未启用：${reason}` }],
  };
}

export function capabilitySummary(capabilities) {
  return Object.entries(capabilities)
    .filter(([, value]) => value && typeof value === 'object' && 'enabled' in value)
    .map(([key, value]) => ({ key, enabled: value.enabled, reason: value.reason }));
}
