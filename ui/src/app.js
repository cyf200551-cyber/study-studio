/**
 * Antigravity Study Studio — Interactive MCP App Client
 * Built with @modelcontextprotocol/ext-apps SDK.
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Study Studio', version: '1.1.0' }, {});
const standaloneMode = Boolean(document.querySelector('meta[name=study-session]'));

async function callServerToolBridge({ name, arguments: args = {} }) {
  if (standaloneMode) {
    const session = document.querySelector('meta[name=study-session]');
    const profile = document.querySelector('meta[name=study-profile]')?.content;
    const post = () => fetch('/api/tool', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Study-Session': session.content },
      body: JSON.stringify({ name, arguments: args }),
    });
    let resp = await post();
    // Only an explicit pre-handler session rejection is safe to retry.
    if (resp.status === 403 && resp.headers.has('x-study-profile')) {
      if (!profile || resp.headers.get('x-study-profile') !== profile) {
        throw new Error('端口已切换到其他学习档案，请核对启动目录。');
      }
      const page = await fetch('/', { cache: 'no-store', redirect: 'error' });
      const html = await page.text();
      const token = html.match(/name="study-session" content="([a-f0-9]{64})"/)?.[1];
      if (!page.ok || !token || !html.includes('name="study-profile" content="' + profile + '"')) {
        throw new Error('无法确认原学习档案，请检查服务。');
      }
      session.content = token;
      resp = await post();
    }
    return await resp.json();
  }
  return await app.callServerTool({ name, arguments: args });
}

const state = {
  catalog: null,
  focusDetail: null,
  mainView: 'learn', // learn | council | interview | ledger | review | orca | import | dispatch | hub
  subTab: 'lesson',  // lesson | concepts | notes | blackboard
  search: '',
  collapsedSections: {},
  noteFilter: 'all',
  armedDeleteNote: null,
  drawerOpen: false,
  railCollapsed: false,
  focusMode: false,
  fontScale: 1,
  revealedReviewIds: {},
  quizSelections: {},
  threadMenuOpen: false,
  hostCapabilities: {},
  loading: true,
  telemetry: null,
  telemetryLoading: false,
  telemetryError: null,
  quotaStripOpen: true,
  orcaFilter: 'all', // all | active | agents
  hub: null,
  hubLoading: false,
  hubError: null,
  dispatch: null,
  dispatchLoading: false,
  dispatchSending: false,
  dispatchError: null,
  dispatchTarget: 'antigravity',
  dispatchBgThread: true,
  dispatchDraft: '',
  newRoomOpen: false,
  selectedArtifact: null,
  artifactViewMode: 'visual', // visual | code
  voiceOpen: true,
  voiceRecording: false,
  voiceBusy: false,
  voicePhase: 'idle', // idle | starting | recording | transcribing
  voiceStartedAt: 0,
  voiceElapsedSec: 0,
  voiceAutoSend: true,
  voiceSpeakReply: false,
  voiceTranscript: '',
  voiceLiveText: '',
  voiceMicLevel: 0,
  voiceStreamState: 'idle',
  voiceError: '',
  voiceCanRetry: false,
  callOpen: false,
  callActive: false,
  callBusy: false,
  callSessionId: '',
  callPhase: 'idle',
  callMuted: false,
  callMicLevel: 0,
  callElapsedSec: 0,
  callTrack: 'delivery',
  callTurns: [],
  callCurrentAiText: '',
  callError: '',
  modelRouteSaving: false,
  council: null,
  councilLoading: false,
  councilError: null,
  councilQuestion: '',
  councilAnswer: '',
  councilSubmitting: null,
  councilReviewA: '',
  councilReviewB: '',
  councilSummaryRoute: '',
  councilRun: null,
  councilRunLoading: false,
  councilRunError: '',
  aiAskQuestion: '',
  aiAskRun: null,
  aiAskLoading: false,
  aiAskError: '',
  aiAskHostTask: '',
  aiAskTurnId: '',
  aiAskTurnRevision: null,
  aiAskManual: '',
  interviewTextQuestion: '',
  interviewTextAnswer: '',
  interviewTextTrack: 'delivery',
  interviewTextRun: null,
  interviewTextLoading: false,
  interviewTextError: '',
  interviewTextHostTask: '',
  interviewTextTurnId: '',
  interviewTextTurnRevision: null,
  interviewTextManual: '',
  pttSupported: false,
  pttListening: false,
  pttText: '',
  pttInterim: '',
  pttError: '',
  pttStartedAt: 0,
  speechPlaying: false,
  speechText: '',
  interviewHistory: [],
};

let aiAskPollTimer = null;
let interviewTextPollTimer = null;
let councilRunPollTimer = null;

/* ---------------- Utilities ---------------- */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pct(v) {
  if (v == null || Number.isNaN(v)) return '未开始';
  return Math.round(v * 100) + '%';
}

function capabilityEnabled(name, fallback = true) {
  const gate = state.catalog?.capabilities?.[name];
  if (!gate || typeof gate !== 'object') return fallback;
  return gate.enabled !== false;
}

function capabilityReason(name) {
  return state.catalog?.capabilities?.[name]?.reason || '';
}

function currentModelRoute() {
  const routing = state.catalog?.modelRouting;
  if (!routing) return null;
  return routing.selectedRoute || (routing.routes || []).find((route) => route.id === routing.selectedRouteId) || null;
}

function availableModelRoutes() {
  return state.catalog?.modelRouting?.routes || [];
}

function configuredApiRoutes() {
  return availableModelRoutes().filter(
    (route) => route.id !== 'host' && route.kind !== 'host' && route.available !== false
  );
}

function routeLabel(routeId) {
  const route = availableModelRoutes().find((item) => item.id === routeId);
  return route ? `${route.icon || '🛣️'} ${route.label}${route.model ? ` · ${route.model}` : ''}` : routeId || 'host';
}

function runStatusLabel(status) {
  if (status === 'running') return '⏳ 运行中';
  if (status === 'completed') return '✅ 完成';
  if (status === 'failed') return '❌ 失败';
  if (status === 'cancelled') return '⏹ 已取消';
  if (status === 'timed_out') return '⌛ 已超时终止';
  return '待启动';
}

function runErrorText(run) {
  if (!run) return '';
  if (run.error?.message) return `${run.error.code ? `[${run.error.code}] ` : ''}${run.error.message}`;
  return '';
}

function formatRelTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : new Date(ts).getTime();
  if (Number.isNaN(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  return `${Math.floor(diffSec / 86400)}天前`;
}

async function refreshTelemetry(force = false) {
  if (state.catalog && !capabilityEnabled('telemetry')) return;
  if (state.telemetryLoading) return;
  state.telemetryLoading = true;
  const hostEl = document.getElementById('telemetryHost');
  if (hostEl) {
    hostEl.innerHTML = renderTelemetryStripInner();
    bindTelemetryEvents();
  }
  try {
    const res = await callServerToolBridge({ name: 'study_app_telemetry', arguments: { force } });
    if (res?.isError) {
      state.telemetryError = res.content?.[0]?.text || '遥测工具调用失败';
      showToast('⚠️ ' + state.telemetryError);
    } else if (res?.structuredContent?.telemetry) {
      state.telemetry = res.structuredContent.telemetry;
      state.telemetryError = null;
    } else {
      state.telemetryError = '遥测返回为空';
    }
  } catch (e) {
    state.telemetryError = String(e?.message || e || '遥测调用失败');
  } finally {
    state.telemetryLoading = false;
  }
  // Avoid disrupting typing or active voice recording/transcription with a full DOM rebuild
  const tag = document.activeElement?.tagName;
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA';
  if ((isTyping || state.voiceRecording || state.voiceBusy || state.callActive) && state.mainView !== 'orca') {
    const h = document.getElementById('telemetryHost');
    if (h) {
      h.innerHTML = renderTelemetryStripInner();
      bindTelemetryEvents();
    }
  } else {
    render();
  }
}

async function loadHub(action = 'audit') {
  if (state.catalog && !capabilityEnabled('hub')) return;
  if (state.hubLoading) return;
  state.hubLoading = true;
  if (state.mainView === 'hub') render();
  try {
    const res = await callServerToolBridge({ name: 'study_app_hub', arguments: { action } });
    if (res?.isError) {
      state.hubError = res.content?.[0]?.text || '共享中心调用失败';
      showToast('⚠️ ' + state.hubError);
    } else if (res?.structuredContent?.hub) {
      state.hub = res.structuredContent.hub;
      state.hubError = null;
      const sr = res.structuredContent.syncResult;
      if (action === 'sync' && sr) {
        showToast(
          sr.createdCount > 0
            ? `✅ 全平台同步完成：新增 ${sr.createdCount} 条链接`
            : '✅ 五端技能均已最新，无需补链'
        );
      }
    }
  } catch (e) {
    state.hubError = String(e?.message || e || '共享中心加载失败');
  } finally {
    state.hubLoading = false;
  }
  render();
}

async function callDispatch(action, params = {}) {
  if (state.catalog && !capabilityEnabled('dispatch')) return null;
  const isHeavy = action === 'send' || action === 'redteam';
  if (isHeavy) {
    if (state.dispatchSending) return null;
    state.dispatchSending = true;
  } else {
    state.dispatchLoading = true;
  }
  if (state.mainView === 'dispatch') render();
  try {
    const res = await callServerToolBridge({ name: 'study_app_dispatch', arguments: { action, ...params } });
    if (res?.isError) {
      state.dispatchError = res.content?.[0]?.text || '派单操作失败';
      showToast('⚠️ ' + state.dispatchError);
      return null;
    }
    const sc = res?.structuredContent;
    if (sc?.dispatch) {
      state.dispatch = sc.dispatch;
      state.dispatchError = null;
      const dels = sc.dispatch.activeRoom?.deliverables || [];
      if (dels.length > 0 && (!state.selectedArtifact || !dels.some((d) => d.file === state.selectedArtifact))) {
        state.selectedArtifact = dels[0].file;
      }
      if (sc.dispatchResult?.deliverable?.file) {
        state.selectedArtifact = sc.dispatchResult.deliverable.file;
      }
    }
    return sc;
  } catch (e) {
    state.dispatchError = String(e?.message || e || '派单服务调用失败');
    showToast('⚠️ ' + state.dispatchError);
    return null;
  } finally {
    state.dispatchLoading = false;
    state.dispatchSending = false;
    render();
    if (isHeavy) {
      // Refresh top spend & telemetry quietly after API spend
      refreshTelemetry(true);
    }
  }
}

function adoptCouncil(council) {
  state.council = council || null;
  if (council) {
    if (!state.councilQuestion) state.councilQuestion = council.question || '';
    if (!state.councilAnswer) state.councilAnswer = council.answer || '';
  }
}

async function loadCouncil(action = 'state', params = {}) {  if (state.councilLoading) return null;
  state.councilLoading = true;
  state.councilError = null;
  if (state.mainView === 'council') render();
  try {
    const res = await callServerToolBridge({
      name: 'study_app_council',
      arguments: { action, ...params },
    });
    if (res?.isError) {
      state.councilError = res.content?.[0]?.text || '四狼会诊调用失败';
      showToast('⚠️ ' + state.councilError);
      return null;
    }
    const sc = res?.structuredContent || {};
    if (sc.council !== undefined) adoptCouncil(sc.council);
    if (sc.modelRouting && state.catalog) state.catalog.modelRouting = sc.modelRouting;
    return sc;
  } catch (e) {
    state.councilError = String(e?.message || e || '四狼会诊调用失败');
    showToast('⚠️ ' + state.councilError);
    return null;
  } finally {
    state.councilLoading = false;
    if (state.mainView === 'council') render();
  }
}

async function prepareCouncil() {
  if (state.councilLoading) return;
  const question = (state.councilQuestion || '').trim();
  const answer = (state.councilAnswer || '').trim();
  if (!question) return showToast('请先写下要会诊的问题');
  if (!answer) return showToast('请先写下你的作答，四狼才有东西可审');
  state.councilLoading = true;
  if (state.mainView === 'council') render();
  try {
    const res = await callServerToolBridge({
      name: 'study_app_council',
      arguments: {
        action: 'prepare',
        question,
        answer,
        lessonId: state.focusDetail?.lesson?.id || state.catalog?.focus?.lessonId || undefined,
        idempotencyKey:
          globalThis.crypto?.randomUUID?.() || `ui-council-${Date.now().toString(36)}`,
      },
    });
    if (res?.isError) {
      state.councilError = res.content?.[0]?.text || '四狼会诊准备失败';
      showToast('⚠️ ' + state.councilError);
      return null;
    }
    adoptCouncil(res?.structuredContent?.council || null);
    state.councilError = null;
    showToast('🐺 四狼回合已持久化，可交给宿主或各模型审阅');
    return state.council;
  } catch (e) {
    state.councilError = String(e?.message || e || '四狼会诊准备失败');
    showToast('⚠️ ' + state.councilError);
    return null;
  } finally {
    state.councilLoading = false;
    if (state.mainView === 'council') render();
  }
}

async function submitWolfReview(roleId, turnId) {
  if (state.councilSubmitting) return;
  const text = (document.getElementById('wolfReview-' + roleId)?.value || '').trim();
  if (!text) return showToast('请先粘贴该狼的审阅内容');
  const scoreRaw = document.getElementById('wolfScore-' + roleId)?.value;
  const score = scoreRaw === '' || scoreRaw == null ? undefined : Number(scoreRaw);
  if (score !== undefined && (!Number.isFinite(score) || score < 0 || score > 10)) {
    return showToast('评分需在 0–10 之间');
  }
  state.councilSubmitting = roleId;
  if (state.mainView === 'council') render();
  try {
    const res = await callServerToolBridge({
      name: 'study_submit_turn',
      arguments: {
        turnId,
        idempotencyKey: `ui:${state.council?.id || 'council'}:${roleId}`,
        result: {
          text,
          score,
          reviewer: state.council?.roles?.find((role) => role.roleId === roleId)?.name || roleId,
        },
      },
    });
    if (res?.isError) {
      showToast('⚠️ ' + (res.content?.[0]?.text || '提交失败'));
      return null;
    }
    if (res?.structuredContent?.council) adoptCouncil(res.structuredContent.council);
    if (res?.structuredContent?.catalog && state.catalog) {
      state.catalog.councilSummary = res.structuredContent.catalog.councilSummary || state.catalog.councilSummary;
      state.catalog.turnCount = res.structuredContent.catalog.turnCount;
    }
    showToast(
      state.council?.status === 'complete' ? '📜 四狼交齐，已本地合议' : '✅ 这一狼的审阅已持久化'
    );
    return res;
  } finally {
    state.councilSubmitting = null;
    if (state.mainView === 'council') render();
  }
}

function buildCouncilHostPrompt() {
  const council = state.council;
  if (!council) {
    return [
      '[四狼教子会诊] 请先调用 study_council_prepare 为下面这份作答准备四个独立审阅回合：',
      `问题：${state.councilQuestion || '（未填写）'}`,
      `我的作答：${state.councilAnswer || '（未填写）'}`,
      '然后按四只狼的不同职责分别审阅，并对每个 turn 调用 study_submit_turn 回传；四狼交齐后读取 study_get_council 的合议结论，再给我一句话改进动作。',
    ].join('\n');
  }
  return [
    `[四狼教子会诊 · ${council.id}] 四个角色回合已持久化，请分别完成并回传，禁止把四狼写成同一段：`,
    ...council.roles.map(
      (role) =>
        `- ${role.name}（${role.focus}）路由 ${role.routeLabel}${
          role.model ? ` · ${role.model}` : ''
        }，turnId=${role.turnId}`
    ),
    '',
    ...council.turns.map(
      (turn) => `### ${turn.roleId || ''} ${turn.routeLabel}\n${turn.prompt}`
    ),
    '',
    '每个角色完成后调用 study_submit_turn(turnId, idempotencyKey, result={text,score,verdict,strengths,gaps,nextStep})。',
  ].join('\n');
}

/* ---------------- Explicit real-model actions ---------------- */

async function pollRunOnce(toolName, runId) {
  const res = await callServerToolBridge({
    name: toolName,
    arguments: { action: 'poll', runId },
  });
  if (res?.isError) throw new Error(res.content?.[0]?.text || '读取模型运行失败');
  return res?.structuredContent?.run || null;
}

async function cancelModelRun(toolName, runId) {
  const res = await callServerToolBridge({
    name: toolName,
    arguments: { action: 'cancel', runId },
  });
  if (res?.isError) throw new Error(res.content?.[0]?.text || '取消失败');
  return res?.structuredContent?.run || null;
}

function stopTimer(name) {
  if (name === 'aiAsk' && aiAskPollTimer) { clearTimeout(aiAskPollTimer); aiAskPollTimer = null; }
  if (name === 'interviewText' && interviewTextPollTimer) { clearTimeout(interviewTextPollTimer); interviewTextPollTimer = null; }
  if (name === 'council' && councilRunPollTimer) { clearTimeout(councilRunPollTimer); councilRunPollTimer = null; }
}

async function pollLearningRun(runId) {
  if (!runId) return;
  try {
    const run = await pollRunOnce('study_app_ask', runId);
    if (!run) return;
    state.aiAskRun = run;
    state.aiAskError = runErrorText(run);
    render();
    if (run.status === 'running') {
      aiAskPollTimer = setTimeout(() => pollLearningRun(runId), 700);
    } else {
      stopTimer('aiAsk');
    }
  } catch (error) {
    state.aiAskError = String(error?.message || error || '读取模型运行失败');
    stopTimer('aiAsk');
    render();
  }
}

async function startLearningAsk() {
  const question = (state.aiAskQuestion || '').trim();
  if (!question) return showToast('请先写下要问的问题');
  const route = currentModelRoute();
  if (!route) return showToast('请先在顶栏选择一个显式路由');
  if (route.available === false) {
    return showToast('🔒 ' + (route.unavailableReason || '该路由未配置凭据'));
  }
  stopTimer('aiAsk');
  state.aiAskLoading = true;
  state.aiAskError = '';
  state.aiAskRun = null;
  state.aiAskHostTask = '';
  state.aiAskTurnId = '';
  state.aiAskTurnRevision = null;
  render();
  try {
    const isHost = route.kind === 'host' || route.id === 'host';
    const common = {
      routeId: route.id,
      lessonId: state.focusDetail?.lesson?.id || state.catalog?.focus?.lessonId || undefined,
      question,
      idempotencyKey: `ui-ask-${Date.now().toString(36)}`,
    };
    if (isHost) {
      const res = await callServerToolBridge({
        name: 'study_app_ask',
        arguments: { action: 'prepare_host', ...common },
      });
      if (res?.isError) throw new Error(res.content?.[0]?.text || '生成宿主任务失败');
      const sc = res.structuredContent || {};
      state.aiAskHostTask = sc.hostTask || '';
      state.aiAskTurnId = sc.turn?.id || '';
      state.aiAskTurnRevision = sc.turn?.revision ?? 0;
      showToast('📋 宿主任务已生成：复制给宿主，或把回答人工回填');
    } else {
      const res = await callServerToolBridge({
        name: 'study_app_ask',
        arguments: { action: 'start', ...common },
      });
      if (res?.isError) throw new Error(res.content?.[0]?.text || '启动模型问答失败');
      const run = res.structuredContent?.run;
      state.aiAskRun = run || null;
      if (run?.status === 'running') {
        aiAskPollTimer = setTimeout(() => pollLearningRun(run.id), 700);
      } else if (run) {
        state.aiAskError = runErrorText(run);
      }
    }
  } catch (error) {
    state.aiAskError = String(error?.message || error || '模型问答失败');
    showToast('⚠️ ' + state.aiAskError);
  } finally {
    state.aiAskLoading = false;
    render();
  }
}

async function cancelLearningAsk() {
  const runId = state.aiAskRun?.id;
  if (!runId) return;
  stopTimer('aiAsk');
  try {
    state.aiAskRun = await cancelModelRun('study_app_ask', runId);
    state.aiAskError = runErrorText(state.aiAskRun);
    showToast('⏹ 已取消本次模型问答');
  } catch (error) {
    state.aiAskError = String(error?.message || error || '取消失败');
    showToast('⚠️ ' + state.aiAskError);
  }
  render();
}

async function submitAiAskManual() {
  const text = (document.getElementById('aiAskManual')?.value || state.aiAskManual || '').trim();
  if (!state.aiAskTurnId) return showToast('请先生成宿主任务');
  if (!text) return showToast('请先粘贴宿主的回答');
  try {
    const res = await callServerToolBridge({
      name: 'study_submit_turn',
      arguments: {
        turnId: state.aiAskTurnId,
        expectedRevision: state.aiAskTurnRevision,
        idempotencyKey: `ui-manual-ask:${state.aiAskTurnId}`,
        result: { text, reviewer: '宿主模型' },
      },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '回填失败');
    state.aiAskManual = '';
    state.aiAskHostTask = '';
    state.aiAskRun = {
      status: 'completed',
      result: { answer: text, turn: res.structuredContent?.turn || null },
    };
    showToast('✅ 宿主回答已回填并持久化');
  } catch (error) {
    showToast('⚠️ ' + String(error?.message || error));
  }
  render();
}

async function pollInterviewTextRun(runId) {
  if (!runId) return;
  try {
    const run = await pollRunOnce('study_app_interview_text', runId);
    if (!run) return;
    state.interviewTextRun = run;
    state.interviewTextError = runErrorText(run);
    render();
    if (run.status === 'running') {
      interviewTextPollTimer = setTimeout(() => pollInterviewTextRun(runId), 700);
    } else {
      stopTimer('interviewText');
    }
  } catch (error) {
    state.interviewTextError = String(error?.message || error || '读取文字面试失败');
    stopTimer('interviewText');
    render();
  }
}

async function startInterviewText() {
  const question = (state.interviewTextQuestion || '').trim();
  const answer = (state.interviewTextAnswer || '').trim();
  if (!question) return showToast('请先输入面试题');
  if (!answer) return showToast('请先写下你的文字作答');
  const route = currentModelRoute();
  if (!route) return showToast('请先在顶栏选择一个显式路由');
  if (route.available === false) {
    return showToast('🔒 ' + (route.unavailableReason || '该路由未配置凭据'));
  }
  stopTimer('interviewText');
  state.interviewTextLoading = true;
  state.interviewTextError = '';
  state.interviewTextRun = null;
  state.interviewTextHostTask = '';
  state.interviewTextTurnId = '';
  state.interviewTextTurnRevision = null;
  render();
  try {
    const isHost = route.kind === 'host' || route.id === 'host';
    const common = {
      routeId: route.id,
      lessonId: state.focusDetail?.lesson?.id || state.catalog?.focus?.lessonId || undefined,
      question,
      answer,
      track: state.interviewTextTrack,
      idempotencyKey: `ui-interview-text-${Date.now().toString(36)}`,
    };
    if (isHost) {
      const res = await callServerToolBridge({
        name: 'study_app_interview_text',
        arguments: { action: 'prepare_host', ...common },
      });
      if (res?.isError) throw new Error(res.content?.[0]?.text || '生成面试宿主任务失败');
      const sc = res.structuredContent || {};
      state.interviewTextHostTask = sc.hostTask || '';
      state.interviewTextTurnId = sc.turn?.id || '';
      state.interviewTextTurnRevision = sc.turn?.revision ?? 0;
      showToast('📋 面试宿主任务已生成，可复制或人工回填');
    } else {
      const res = await callServerToolBridge({
        name: 'study_app_interview_text',
        arguments: { action: 'start', ...common },
      });
      if (res?.isError) throw new Error(res.content?.[0]?.text || '启动文字面试失败');
      const run = res.structuredContent?.run;
      state.interviewTextRun = run || null;
      if (run?.status === 'running') {
        interviewTextPollTimer = setTimeout(() => pollInterviewTextRun(run.id), 700);
      } else if (run) {
        state.interviewTextError = runErrorText(run);
      }
    }
  } catch (error) {
    state.interviewTextError = String(error?.message || error || '文字面试失败');
    showToast('⚠️ ' + state.interviewTextError);
  } finally {
    state.interviewTextLoading = false;
    render();
  }
}

async function cancelInterviewText() {
  const runId = state.interviewTextRun?.id;
  if (!runId) return;
  stopTimer('interviewText');
  try {
    state.interviewTextRun = await cancelModelRun('study_app_interview_text', runId);
    state.interviewTextError = runErrorText(state.interviewTextRun);
    showToast('⏹ 已取消文字面试运行');
  } catch (error) {
    state.interviewTextError = String(error?.message || error || '取消失败');
  }
  render();
}

async function submitInterviewTextManual() {
  const text = (document.getElementById('interviewTextManual')?.value || state.interviewTextManual || '').trim();
  if (!state.interviewTextTurnId) return showToast('请先生成面试宿主任务');
  if (!text) return showToast('请先粘贴宿主的回答');
  try {
    const res = await callServerToolBridge({
      name: 'study_submit_turn',
      arguments: {
        turnId: state.interviewTextTurnId,
        expectedRevision: state.interviewTextTurnRevision,
        idempotencyKey: `ui-manual-interview:${state.interviewTextTurnId}`,
        result: { text, reviewer: '宿主模型' },
      },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '回填失败');
    state.interviewTextManual = '';
    state.interviewTextHostTask = '';
    state.interviewTextRun = {
      status: 'completed',
      result: { answer: text, turn: res.structuredContent?.turn || null },
    };
    showToast('✅ 面试回答已回填并持久化');
  } catch (error) {
    showToast('⚠️ ' + String(error?.message || error));
  }
  render();
}

function councilRouteDefaults() {
  const routes = configuredApiRoutes();
  const ids = routes.map((route) => route.id);
  const a = ids.includes(state.councilReviewA) ? state.councilReviewA : ids[0] || '';
  const b = ids.filter((id) => id !== a).includes(state.councilReviewB)
    ? state.councilReviewB
    : ids.find((id) => id !== a) || '';
  const summary = ids.includes(state.councilSummaryRoute)
    ? state.councilSummaryRoute
    : ids[0] || '';
  return { a, b, summary, routes };
}

async function pollCouncilRun(runId) {
  if (!runId) return;
  try {
    const run = await pollRunOnce('study_app_council', runId);
    if (!run) return;
    state.councilRun = run;
    state.councilRunError = runErrorText(run);
    render();
    if (run.status === 'running') {
      councilRunPollTimer = setTimeout(() => pollCouncilRun(runId), 700);
    } else {
      stopTimer('council');
    }
  } catch (error) {
    state.councilRunError = String(error?.message || error || '读取会诊运行失败');
    stopTimer('council');
    render();
  }
}

async function startRealCouncilRun() {
  const question = (state.councilQuestion || '').trim();
  const answer = (state.councilAnswer || '').trim();
  if (!question) return showToast('请先写下要会诊的问题');
  if (!answer) return showToast('请先写下你的作答');
  const { a, b, summary } = councilRouteDefaults();
  if (!a || !b) return showToast('至少需要两个已配置的非宿主模型路由');
  if (a === b) return showToast('两个评审必须选择不同模型');
  if (!summary) return showToast('请选择汇总模型');
  stopTimer('council');
  state.councilRunLoading = true;
  state.councilRunError = '';
  state.councilRun = null;
  render();
  try {
    const res = await callServerToolBridge({
      name: 'study_app_council',
      arguments: {
        action: 'run',
        question,
        answer,
        lessonId: state.focusDetail?.lesson?.id || state.catalog?.focus?.lessonId || undefined,
        reviewRouteIds: [a, b],
        summaryRouteId: summary,
        idempotencyKey: `ui-council-run-${Date.now().toString(36)}`,
      },
    });
    if (res?.isError) throw new Error(res.content?.[0]?.text || '启动真实会诊失败');
    const run = res.structuredContent?.run;
    state.councilRun = run || null;
    if (run?.status === 'running') {
      councilRunPollTimer = setTimeout(() => pollCouncilRun(run.id), 700);
    } else if (run) {
      state.councilRunError = runErrorText(run);
    }
  } catch (error) {
    state.councilRunError = String(error?.message || error || '真实会诊失败');
    showToast('⚠️ ' + state.councilRunError);
  } finally {
    state.councilRunLoading = false;
    render();
  }
}

async function cancelRealCouncilRun() {
  const runId = state.councilRun?.id;
  if (!runId) return;
  stopTimer('council');
  try {
    state.councilRun = await cancelModelRun('study_app_council', runId);
    state.councilRunError = runErrorText(state.councilRun);
    showToast('⏹ 已取消真实会诊运行');
  } catch (error) {
    state.councilRunError = String(error?.message || error || '取消失败');
  }
  render();
}

/* ---------------- Local push-to-talk + local speech playback ---------------- */

const INTERVIEW_HISTORY_KEY = 'study-interview-history-v1';
let pttRecognition = null;
let pttKeyboardBound = false;

function getSpeechRecognitionCtor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function loadInterviewHistory() {
  try {
    const raw = globalThis.localStorage?.getItem(INTERVIEW_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveInterviewHistory(entry) {
  state.interviewHistory = [entry, ...(state.interviewHistory || [])].slice(0, 8);
  try {
    globalThis.localStorage?.setItem(INTERVIEW_HISTORY_KEY, JSON.stringify(state.interviewHistory));
  } catch (_) {}
}

function updatePttDom() {
  const label = document.getElementById('pttStatusLabel');
  if (label) {
    label.textContent = state.pttListening
      ? '🔴 正在听你说话，松开即停'
      : state.pttSupported
      ? '🎙️ 按住说话（或按住空格）'
      : '⌨️ 当前浏览器不支持本地听写，可直接输入文字';
  }
  const btn = document.getElementById('pttHoldBtn');
  if (btn) btn.classList.toggle('recording', state.pttListening);
  const input = document.getElementById('pttTranscriptInput');
  if (input && document.activeElement !== input) {
    input.value = state.pttText + (state.pttInterim ? ` ${state.pttInterim}` : '');
  }
  const err = document.getElementById('pttErrorLabel');
  if (err) err.textContent = state.pttError || '';
}

function startLocalPtt() {
  if (state.pttListening) return;
  const Ctor = getSpeechRecognitionCtor();
  state.pttSupported = Boolean(Ctor);
  if (!Ctor) {
    state.pttError = '当前浏览器不支持 Web Speech 本地听写；可直接输入文字，或启用服务端语音能力。';
    showToast('⚠️ ' + state.pttError);
    updatePttDom();
    return;
  }
  state.pttError = '';
  state.pttInterim = '';
  try {
    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (event) => {
      let finalText = '';
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const item = event.results[i];
        if (item.isFinal) finalText += item[0].transcript;
        else interim += item[0].transcript;
      }
      if (finalText) state.pttText = `${state.pttText}${finalText}`.trim();
      state.pttInterim = interim;
      updatePttDom();
    };
    rec.onerror = (event) => {
      state.pttListening = false;
      state.pttError = event?.error === 'not-allowed' ? '麦克风权限被拒绝' : `本地听写失败：${event?.error || '未知错误'}`;
      updatePttDom();
    };
    rec.onend = () => {
      state.pttListening = false;
      state.pttInterim = '';
      updatePttDom();
    };
    rec.start();
    pttRecognition = rec;
    state.pttListening = true;
    state.pttStartedAt = Date.now();
    updatePttDom();
  } catch (e) {
    state.pttListening = false;
    state.pttError = String(e?.message || e || '本地听写启动失败');
    updatePttDom();
  }
}

function stopLocalPtt() {
  try {
    pttRecognition?.stop?.();
  } catch (_) {}
  state.pttListening = false;
  state.pttInterim = '';
  updatePttDom();
}

function cancelLocalPtt() {
  try {
    pttRecognition?.abort?.();
  } catch (_) {}
  pttRecognition = null;
  state.pttListening = false;
  state.pttText = '';
  state.pttInterim = '';
  state.pttError = '';
  updatePttDom();
}

function updateSpeechDom() {
  const status = document.getElementById('speechStatusLabel');
  if (status) status.textContent = state.speechPlaying ? '🔊 本地扬声器播报中' : '🔈 本地播报待命';
  const cancel = document.getElementById('localCancelSpeechBtn');
  if (cancel) cancel.disabled = !state.speechPlaying;
  const mute = document.getElementById('voiceCancelSpeakBtn');
  if (mute) mute.disabled = !state.speechPlaying;
}

function speakLocalText(text) {
  const value = String(text || state.pttText || state.speechText || '').trim();
  if (!value) return showToast('没有可播报的文字');
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return showToast('当前浏览器不支持本地语音合成，请使用文字');
  }
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(value.slice(0, 600));
    utterance.lang = 'zh-CN';
    utterance.rate = 1.02;
    utterance.pitch = 1;
    utterance.onstart = () => {
      state.speechPlaying = true;
      state.speechText = value;
      updateSpeechDom();
    };
    utterance.onend = () => {
      state.speechPlaying = false;
      updateSpeechDom();
    };
    utterance.onerror = () => {
      state.speechPlaying = false;
      updateSpeechDom();
    };
    window.speechSynthesis.speak(utterance);
    state.speechPlaying = true;
    updateSpeechDom();
  } catch (e) {
    state.speechPlaying = false;
    showToast('本地播报失败：' + (e?.message || e));
  }
}

function cancelLocalSpeech() {
  try {
    window.speechSynthesis?.cancel?.();
  } catch (_) {}
  state.speechPlaying = false;
  updateSpeechDom();
  showToast('已取消本地播报');
}

function bindPttKeyboard() {
  if (pttKeyboardBound || typeof document === 'undefined') return;
  pttKeyboardBound = true;
  document.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' || event.repeat || state.mainView !== 'interview') return;
    const tag = event.target?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(tag) || event.target?.isContentEditable) return;
    event.preventDefault();
    startLocalPtt();
  });
  document.addEventListener('keyup', (event) => {
    if (event.code !== 'Space' || state.mainView !== 'interview') return;
    const tag = event.target?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(tag) || event.target?.isContentEditable) return;
    event.preventDefault();
    stopLocalPtt();
  });
}

async function sendPttToMentor(lesson) {
  const text = (document.getElementById('pttTranscriptInput')?.value || state.pttText || '').trim();
  if (!text) return showToast('先说点什么，或直接输入文字');
  state.pttText = text;
  await sendToMentor(buildVoiceMentorPrompt(text, lesson), { forceTarget: 'current' });
}

function sanitizeHtmlForStaticPreview(rawHtml) {
  let s = String(rawHtml || '');
  // Extract body if full document
  const bodyM = s.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const styleMatches = [...s.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  let inner = bodyM ? bodyM[1] : s;
  inner = inner
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
  // Avoid leaking global body styles into studio page; wrap safely
  const safeStyle = styleMatches
    .join('\n')
    .replace(/\b(html|body|:root)\b/gi, '.art-preview-inner');
  return `${safeStyle ? `<style>${safeStyle}</style>` : ''}<div class="art-preview-inner">${inner}</div>`;
}

let voiceTickTimer = null;
let voicePollTimer = null;
let voicePollInFlight = false;

function formatVoiceClock(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function stopVoiceTimers() {
  clearInterval(voiceTickTimer);
  clearInterval(voicePollTimer);
  voiceTickTimer = null;
  voicePollTimer = null;
  voicePollInFlight = false;
}

function startVoiceTicker(lesson) {
  stopVoiceTimers();
  voiceTickTimer = setInterval(() => {
    if (!state.voiceRecording) {
      stopVoiceTimers();
      return;
    }
    state.voiceElapsedSec = Math.floor((Date.now() - state.voiceStartedAt) / 1000);
    const el = document.getElementById('voiceTimerLabel');
    if (el) {
      el.textContent = formatVoiceClock(state.voiceElapsedSec);
    }
  }, 250);

  // Lightweight 260ms in-place live subtitle + mic meter updater (0 chat tokens, NO full DOM rebuild)
  voicePollTimer = setInterval(async () => {
    if (!state.voiceRecording || state.voiceBusy || voicePollInFlight) return;
    voicePollInFlight = true;
    try {
      const r = await callVoiceTool({ action: 'poll' });
      const live = r?.sc?.voiceLive;
      if (!live) return;
      state.voiceLiveText = live.liveText || '';
      state.voiceMicLevel = live.micLevel || 0;
      state.voiceStreamState = live.streamState || 'streaming';

      const txtEl = document.getElementById('voiceLiveText');
      if (txtEl) {
        txtEl.textContent = state.voiceLiveText || '🎙️ 请直接开口讲思路，实时字幕会边说边出...';
        txtEl.scrollLeft = txtEl.scrollWidth;
      }
      const lvlEl = document.getElementById('voiceLevelFill');
      if (lvlEl) {
        lvlEl.style.width = `${Math.max(4, Math.min(100, state.voiceMicLevel))}%`;
      }
      const badgeEl = document.getElementById('voiceStreamBadge');
      if (badgeEl) {
        badgeEl.textContent =
          state.voiceStreamState === 'streaming'
            ? '⚡ 边说边转中'
            : state.voiceStreamState === 'connecting'
            ? '🔗 连接流式识别...'
            : '💾 本地备份兜底';
      }
      // If 6-minute safety cap triggered auto-save in backend, seamlessly finalize & send!
      if (live.autoStopped && state.voiceRecording && !state.voiceBusy) {
        handleVoiceStartStop(lesson);
      }
    } finally {
      voicePollInFlight = false;
    }
  }, 260);
}

function buildVoiceMentorPrompt(transcript, lesson) {
  const speakHint = state.voiceSpeakReply
    ? '\n（已开启耳机念评语：回复完后请顺手调用 study_speak_summary 把 2 句核心大白话点拨念进我耳机）'
    : '';
  const weak = lesson?.weakestConcept ? `｜当前最弱概念：${lesson.weakestConcept.title}` : '';
  return `[🎙️ 口述作答 · ${lesson?.id || ''} ${lesson?.title || ''}${weak}]\n以下是我对着题目直接口述的原始思路（纯转写，可能有同音错字，请结合上下文理解）：\n\n“${transcript}”\n\n请你直接按 Antigravity 导师标准判分（对在哪 / 卡在哪 1 个因果 / 给下一步追问），并调用 study_record_answer 更新学习工作台掌握度。${speakHint}`;
}

async function callVoiceTool(args) {
  try {
    const res = await callServerToolBridge({ name: 'study_app_voice', arguments: args });
    if (res?.isError) {
      const errText = res.content?.[0]?.text || '语音工具调用失败';
      return { ok: false, error: errText, sc: res?.structuredContent || null };
    }
    return { ok: true, error: '', sc: res?.structuredContent || {} };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || '语音请求失败'), sc: null };
  }
}

let callPollTimer = null;
let callPollInFlight = false;

function stopCallTimers() {
  clearInterval(callPollTimer);
  callPollTimer = null;
  callPollInFlight = false;
}

function callPhaseLabel(phase) {
  if (phase === 'connecting') return '🔗 正在拨号连线...';
  if (phase === 'listening') return '🎙️ 听你作答中（随时可说）';
  if (phase === 'thinking') return '⚡ 面试官思考中...';
  if (phase === 'speaking') return '🔊 面试官提问中（开口即打断）';
  if (phase === 'error') return '⚠️ 通话异常';
  return '📞 准备就绪';
}

function renderCallLogHtml() {
  const rows = (state.callTurns || []).map(
    (t) =>
      `<div style="margin-bottom:4px;font-size:12px;line-height:1.45"><b style="color:${
        t.role === 'interviewer' ? '#6ee7b7' : '#93c5fd'
      }">${t.role === 'interviewer' ? '面试官' : '我'}：</b>${esc(t.text)}</div>`
  );
  if (state.callCurrentAiText) {
    rows.push(
      `<div style="margin-bottom:4px;font-size:12px;line-height:1.45"><b style="color:#6ee7b7">面试官：</b>${esc(
        state.callCurrentAiText
      )}<span style="opacity:.6">▌</span></div>`
    );
  }
  return rows.length
    ? rows.join('')
    : '<div style="font-size:12px;opacity:.65">接通后面试官会先开口出题，戴好耳机直接回答即可…</div>';
}

async function callInterviewTool(args) {
  try {
    const res = await callServerToolBridge({ name: 'study_app_interview', arguments: args });
    if (res?.isError) {
      const errText = res.content?.[0]?.text || '电话面试工具调用失败';
      return { ok: false, error: errText, sc: res?.structuredContent || null };
    }
    return { ok: true, error: '', sc: res?.structuredContent || {} };
  } catch (e) {
    return { ok: false, error: String(e?.message || e || '电话请求失败'), sc: null };
  }
}

function startCallPolling() {
  stopCallTimers();
  callPollTimer = setInterval(async () => {
    if (!state.callActive || callPollInFlight) return;
    callPollInFlight = true;
    try {
      const r = await callInterviewTool({ action: 'poll' });
      const c = r?.sc?.interviewCall;
      if (c) {
        state.callPhase = c.phase || state.callPhase;
        state.callSessionId = c.id || state.callSessionId || '';
        state.callMuted = !!c.muted;
        state.callMicLevel = Number(c.micLevel || 0);
        state.callElapsedSec = Number(c.elapsedSec || 0);
        state.callTurns = Array.isArray(c.turns) ? c.turns : [];
        state.callCurrentAiText = c.currentAiText || '';
        if (c.error) state.callError = c.error;

        const pEl = document.getElementById('callPhaseLabel');
        if (pEl) pEl.textContent = callPhaseLabel(state.callPhase);
        const tEl = document.getElementById('callTimerLabel');
        if (tEl) tEl.textContent = formatVoiceClock(state.callElapsedSec);
        const lvlEl = document.getElementById('callLevelFill');
        if (lvlEl) lvlEl.style.width = `${Math.max(4, state.callMicLevel)}%`;
        const logEl = document.getElementById('callLogBox');
        if (logEl) {
          logEl.innerHTML = renderCallLogHtml();
          logEl.scrollTop = logEl.scrollHeight;
        }
        if (!c.active && state.callActive) {
          if (c.lastHangupReason === 'voice_command') showToast('已通过语音口令物理挂断');
          if (c.lastHangupReason === 'repeat_loop_guard') showToast('连续重复提问，已自动挂断');
          state.callActive = false;
          state.callSessionId = '';
          stopCallTimers();
          render();
        }
      }
    } finally {
      callPollInFlight = false;
    }
  }, 320);
}

async function handleStartInterviewCall() {
  if (state.callBusy || state.callActive) return;
  if (!capabilityEnabled('interview')) {
    showToast('🔒 电话面试未启用：' + (capabilityReason('interview') || '请先配置语音能力'));
    return;
  }
  if (
    document.hidden ||
    !['callHangupPreview', 'interviewHangupPreview'].some(
      (id) => document.getElementById(id)?.getClientRects().length
    )
  ) {
    showToast('请先打开电话面试面板并确认挂断按钮可见');
    return;
  }
  state.callBusy = true;
  state.callError = '';
  state.callSessionId = '';
  state.callTurns = [];
  state.callCurrentAiText = '';
  state.callElapsedSec = 0;
  state.callPhase = 'connecting';
  render();
  try {
    const r = await callInterviewTool({ action: 'start', track: state.callTrack, confirmUiOpen: true });
    if (!r.ok) {
      state.callError = r.error;
      state.callPhase = 'error';
      showToast(`⚠️ 拨号失败：${r.error}`);
      return;
    }
    state.callActive = true;
    state.callOpen = true;
    const c = r.sc?.interviewCall || {};
    state.callPhase = c.phase || 'thinking';
    state.callSessionId = c.id || '';
    startCallPolling();
    showToast('📞 面试电话已接通，请戴好耳机！');
  } finally {
    state.callBusy = false;
    render();
  }
}

async function handleStopInterviewCall(lesson) {
  if (state.callBusy) return;
  state.callBusy = true;
  stopCallTimers();
  render();
  try {
    const r = await callInterviewTool({ action: 'stop', sessionId: state.callSessionId || undefined });
    state.callActive = false;
    state.callPhase = 'idle';
    state.callSessionId = '';
    const ir = r?.sc?.interviewResult || {};
    const txt = (ir.transcriptText || '').trim();
    if (Array.isArray(ir.turns)) state.callTurns = ir.turns;
    if (txt || (ir.turns || []).length) {
      saveInterviewHistory({
        at: new Date().toISOString(),
        track: state.callTrack,
        durationSec: ir.durationSec || 0,
        turns: ir.turns || state.callTurns || [],
        transcriptText: txt,
        summary: txt.split('\n').slice(0, 3).join(' '),
      });
    }
    if (txt) {
      showToast(`📞 已挂断（${ir.durationSec || 0}s），正交由 Antigravity 导师复盘`);
      await sendToMentor(
        `我刚完成了一轮「实时电话模拟面试」（耗时 ${ir.durationSec || 0} 秒，聚焦课程《${
          lesson?.title || '当前课程'
        }》）。以下是通话实录：\n\n${txt}\n\n请按导师标准逐题指出我答对的点、因果/成本/兜底漏洞，给出 0-10 评分，并调用 study_record_answer 写回掌握度。`,
        { forceTarget: 'current' }
      );
    } else {
      showToast('📞 已挂断电话面试');
    }
  } finally {
    state.callBusy = false;
    render();
  }
}

async function finalizeVoiceTranscript(sc, lesson) {
  const vr = sc?.voiceResult || {};
  const text = (vr.transcript || '').trim();
  if (sc?.voiceStatus?.hasLastRecording) {
    state.voiceCanRetry = true;
  }
  if (!text) {
    state.voiceError = '听写结果为空（没检测到清晰人声），可点「重试听写」或确认耳机麦未静音';
    showToast('⚠️ 没听清语音内容，可点重试或再说一次');
    return;
  }
  state.voiceError = '';
  state.voiceTranscript = text;
  const modeTag = vr.mode === 'streaming' ? '流式直出' : vr.chunks > 1 ? `${vr.chunks}段拼接` : '保底听写';
  if (state.voiceAutoSend) {
    showToast(`⚡ ${modeTag}（${vr.secs}s），已直发给 Antigravity 导师！`);
    await sendToMentor(buildVoiceMentorPrompt(text, lesson), { forceTarget: 'current' });
  } else {
    showToast(`⚡ ${modeTag}（${vr.secs}s），确认文字后点「发给导师」`);
  }
}

async function handleVoiceRetry(lesson) {
  if (state.voiceBusy || state.voiceRecording) return;
  state.voiceBusy = true;
  state.voicePhase = 'transcribing';
  state.voiceError = '';
  render();
  try {
    const r = await callVoiceTool({ action: 'retry' });
    if (!r.ok) {
      state.voiceError = r.error;
      showToast('⚠️ ' + r.error);
      return;
    }
    await finalizeVoiceTranscript(r.sc, lesson);
  } finally {
    state.voiceBusy = false;
    state.voicePhase = 'idle';
    render();
  }
}

async function handleVoiceStartStop(lesson) {
  if (state.voiceBusy) return;
  if (!state.voiceRecording) {
    state.voiceBusy = true;
    state.voicePhase = 'starting';
    state.voiceError = '';
    render();
    try {
      const r = await callVoiceTool({ action: 'start' });
      if (r.ok && r.sc?.voiceResult?.ok) {
        state.voiceRecording = true;
        state.voicePhase = 'recording';
        state.voiceStartedAt = Date.now();
        state.voiceElapsedSec = 0;
        state.voiceLiveText = '';
        state.voiceMicLevel = 0;
        state.voiceStreamState = r.sc.voiceResult.streaming ? 'connecting' : 'fallback';
        startVoiceTicker(lesson);
        showToast('🎙️ 边说边转已就绪（最长 6 分钟，说完点一下 0.2 秒直发导师）');
      } else {
        state.voicePhase = 'idle';
        state.voiceError = r.error || '麦克风启动失败';
        showToast('⚠️ ' + state.voiceError);
      }
    } finally {
      state.voiceBusy = false;
      render();
    }
    return;
  }

  // Stop & flush real-time streaming ASR (~0.2s) with automatic MP3 batch fallback
  stopVoiceTimers();
  state.voiceRecording = false;
  state.voiceBusy = true;
  state.voicePhase = 'transcribing';
  state.voiceError = '';
  render();
  try {
    const r = await callVoiceTool({ action: 'stop' });
    if (!r.ok) {
      state.voiceError = r.error || '上传听写失败';
      state.voiceCanRetry = true;
      showToast('⚠️ ' + state.voiceError);
      return;
    }
    await finalizeVoiceTranscript(r.sc, lesson);
  } finally {
    state.voiceBusy = false;
    state.voicePhase = 'idle';
    render();
  }
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/**
 * Lightweight, CSP-safe Markdown renderer (strips YAML frontmatter, supports tables/code/quotes/lists).
 */
function renderMarkdown(raw) {
  let md = String(raw || '').replace(/\r\n/g, '\n');
  // Strip YAML frontmatter
  if (md.startsWith('---\n')) {
    const endIdx = md.indexOf('\n---\n', 4);
    if (endIdx !== -1) md = md.slice(endIdx + 5);
  }

  // Extract fenced code blocks first
  const codeBlocks = [];
  md = md.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
    return `\n@@CODEBLOCK_${idx}@@\n`;
  });

  const inlineFormat = (txt) => {
    let out = esc(txt);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    return out;
  };

  const lines = md.split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const cbMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbMatch) {
      const blk = codeBlocks[Number(cbMatch[1])];
      html.push(
        `<div class="code-wrap"><div class="code-head"><span>${esc(blk.lang)}</span><button class="btn-sm copy-code-btn" data-code="${esc(blk.code)}">复制</button></div><pre><code>${esc(blk.code)}</code></pre></div>`
      );
      i++;
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      html.push('<hr>');
      i++;
      continue;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      html.push(`<h${lvl}>${inlineFormat(hMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${qLines.map(inlineFormat).join('<br>')}</blockquote>`);
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())) {
      const splitRow = (r) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => inlineFormat(c.trim()));
      const headers = splitRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitRow(lines[i]));
        i++;
      }
      html.push(
        `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(inlineFormat(lines[i].trim().replace(/^[-*+]\s+/, '')));
        i++;
      }
      html.push(`<ul>${items.map((it) => `<li>${it}</li>`).join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(inlineFormat(lines[i].trim().replace(/^\d+[.)]\s+/, '')));
        i++;
      }
      html.push(`<ol>${items.map((it) => `<li>${it}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,4}\s|>|[-*+]\s|\d+[.)]\s|---+$|@@CODEBLOCK_)/.test(lines[i].trim())
    ) {
      pLines.push(inlineFormat(lines[i].trim()));
      i++;
    }
    html.push(`<p>${pLines.join('<br>')}</p>`);
  }

  return html.join('\n');
}

/* ---------------- Server Tool Calls & Host Messaging ---------------- */

async function callTool(name, args = {}, accept = () => true) {
  try {
    const res = await callServerToolBridge({ name, arguments: args });
    if (!accept()) return null;
    if (res?.isError) {
      const errText = res.content?.[0]?.text || '操作失败';
      showToast('⚠️ ' + errText);
      return null;
    }
    const sc = res?.structuredContent;
    if (sc?.catalog) state.catalog = sc.catalog;
    if (sc?.focusDetail !== undefined) state.focusDetail = sc.focusDetail;
    if (sc?.detail) state.focusDetail = sc.detail;
    if (sc?.modelRouting && state.catalog) state.catalog.modelRouting = sc.modelRouting;
    if (sc?.capabilities && state.catalog) state.catalog.capabilities = sc.capabilities;
    if (sc?.council !== undefined) adoptCouncil(sc.council);
    if (sc?.catalog?.councilSummary && state.catalog) {
      state.catalog.councilSummary = sc.catalog.councilSummary;
    }
    if (sc?.telemetry) {
      state.telemetry = sc.telemetry;
      state.telemetryError = null;
    }
    return sc;
  } catch (e) {
    showToast('⚠️ 调用失败: ' + (e?.message || e));
    return null;
  }
}

async function sendToMentor(promptText, opts = {}) {
  if (standaloneMode) {
    try {
      await navigator.clipboard?.writeText(promptText);
      showToast('📋 已复制导师指令，直接粘贴到当前 AI（Orca/Codex/Claude等）对话框即可');
    } catch {
      window.prompt('复制以下指令发给当前 AI：', promptText);
    }
    return;
  }
  const caps = app.getHostCapabilities?.() || state.hostCapabilities || {};
  const canMsg = Boolean(caps.message);
  const threadMode = opts.forceTarget || state.catalog?.threadMode || 'per_lesson';
  const lessonId = opts.lessonId || state.focusDetail?.lesson?.id || null;
  const lessonTitle = opts.lessonTitle || state.focusDetail?.lesson?.title || '';

  const startNewThread = async () => {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: promptText }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } },
    });
    const convId = res?._meta?.['com.google.antigravity/message']?.conversationId;
    if (convId && lessonId) {
      await callTool('study_app_register_thread', {
        lessonId,
        conversationId: convId,
        title: lessonTitle ? `📚 ${lessonTitle}` : undefined,
      });
      render();
    }
    showToast(
      opts.bgLabel
        ? (convId
            ? `🧵 已在后台独立线程（${convId.slice(0, 8)}）开工，不打断你当前学习`
            : '🧵 已在后台独立线程开工，不打断你当前学习')
        : convId
        ? `🧵 已为本课切出独立新线程（${convId.slice(0, 8)}），去左侧对话列表即可进入`
        : '🧵 已为本课切出独立新线程'
    );
    return true;
  };

  if (threadMode === 'per_lesson' || threadMode === 'new') {
    try {
      await startNewThread();
      return;
    } catch (_) {
      // Fallback to owning conversation if background creation isn't supported
    }
  }

  if (canMsg) {
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: promptText }],
      });
      showToast('✅ 已发送给当前对话导师');
      return;
    } catch (_) {
      try {
        await startNewThread();
        return;
      } catch (_) {}
    }
  }

  try {
    await startNewThread();
    return;
  } catch (_) {}

  try {
    await navigator.clipboard.writeText(promptText);
    showToast('📋 已复制指令到剪贴板，粘贴到新对话即可');
  } catch (_) {
    showToast('💡 请从对话右侧「+ → 学习工作台」打开以直接联动导师对话');
  }
}

/* ---------------- Concept Map SVG ---------------- */

function renderConceptSvg(lesson) {
  const concepts = lesson.concepts || [];
  if (concepts.length === 0) return '';
  const w = 720;
  const h = Math.max(210, 120 + Math.ceil(concepts.length / 2) * 58);
  const cx = w / 2;
  const cy = h / 2;
  const rx = 250;
  const ry = Math.max(70, h / 2 - 38);

  const nodes = concepts.map((c, idx) => {
    const angle = (2 * Math.PI * idx) / concepts.length - Math.PI / 2;
    const nx = cx + rx * Math.cos(angle);
    const ny = cy + ry * Math.sin(angle);
    const m = c.mastery;
    const color =
      m == null ? '#6e7b88' : m >= 0.9 ? '#22c55e' : m >= 0.7 ? '#3b82f6' : '#f59e0b';
    return { ...c, nx, ny, color };
  });

  const edges = nodes
    .map(
      (n) =>
        `<line x1="${cx}" y1="${cy}" x2="${n.nx}" y2="${n.ny}" stroke="${n.color}" stroke-opacity="0.45" stroke-width="2" stroke-dasharray="${n.mastery != null && n.mastery < 0.7 ? '4 3' : ''}"/>`
    )
    .join('');

  const nodeEls = nodes
    .map((n) => {
      const label = n.title.length > 10 ? n.title.slice(0, 10) + '…' : n.title;
      const pctText = n.mastery == null ? '待测' : Math.round(n.mastery * 100) + '%';
      return `
        <g class="kc-svg-node" data-kc-title="${esc(n.title)}" style="cursor:pointer">
          <rect x="${n.nx - 66}" y="${n.ny - 20}" width="132" height="40" rx="9" fill="var(--bg-2)" stroke="${n.color}" stroke-width="2"/>
          <text x="${n.nx}" y="${n.ny - 3}" text-anchor="middle" fill="var(--tx-0)" font-size="11.5" font-weight="700">${esc(label)}</text>
          <text x="${n.nx}" y="${n.ny + 12}" text-anchor="middle" fill="${n.color}" font-size="10.5" font-weight="700">${pctText}</text>
        </g>`;
    })
    .join('');

  const centerTitle = lesson.title.length > 14 ? lesson.title.slice(0, 14) + '…' : lesson.title;
  return `
    <div class="svg-map-wrap">
      <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="display:block">
        ${edges}
        <g>
          <rect x="${cx - 88}" y="${cy - 22}" width="176" height="44" rx="12" fill="var(--brand-soft)" stroke="var(--brand)" stroke-width="2"/>
          <text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="var(--tx-0)" font-size="12" font-weight="700">${esc(centerTitle)}</text>
        </g>
        ${nodeEls}
      </svg>
    </div>`;
}

/* ---------------- Render Views ---------------- */

function getActiveCourse() {
  if (!state.catalog?.courses?.length) return null;
  const fid = state.catalog.focus?.courseId;
  return state.catalog.courses.find((c) => c.id === fid) || state.catalog.courses[0];
}

function renderTopbar() {
  const cat = state.catalog;
  const dueCount = cat?.dueCount || 0;
  const xp = cat?.xp || { total: 0, level: 1, progress: 0, todayXp: 0 };
  const streak = cat?.streak?.currentStreak || 0;
  const mode = cat?.mode || 'guide';
  const threadMode = cat?.threadMode || 'per_lesson';
  const routes = availableModelRoutes();
  const routing = cat?.modelRouting || {};
  const selectedRouteId = routing.selectedRouteId || 'host';
  const selectedRoute = currentModelRoute();
  const councilSummary = cat?.councilSummary;

  const orcaSum = state.telemetry?.orca?.summary || { running: 0, unread: 0, total: 0 };
  const orcaAlertCount = (orcaSum.running || 0) + (orcaSum.unread || 0);

  const routeOptions = (routes.length
    ? routes
    : [{ id: 'host', label: '宿主模型', icon: '🏠', available: true, model: '当前宿主模型' }]
  )
    .map(
      (route) =>
        `<option value="${esc(route.id)}" ${route.id === selectedRouteId ? 'selected' : ''} ${route.available === false ? 'disabled' : ''} title="${esc(route.unavailableReason || route.description || '')}">${esc(route.icon || '🛣️')} ${esc(route.label)}${route.available === false ? '（未配置）' : ''}</option>`
    )
    .join('');

  return `
    <header class="topbar">
      <div class="brand-chip"><span class="brand-dot"></span><span>学习工作台</span></div>
      <nav class="nav-pills">
        <button class="nav-pill ${state.mainView === 'learn' ? 'active' : ''}" data-view="learn">📚 课程</button>
        ${capabilityEnabled('council') ? `<button class="nav-pill ${state.mainView === 'council' ? 'active' : ''}" data-view="council">🐺 四狼会诊 ${councilSummary?.status === 'reviewing' ? '<span class="badge-count">…</span>' : ''}</button>` : ''}
        <button class="nav-pill ${state.mainView === 'interview' ? 'active' : ''}" data-view="interview">🎤 综合面试</button>
        ${!standaloneMode && capabilityEnabled('dispatch') ? `<button class="nav-pill ${state.mainView === 'dispatch' ? 'active' : ''}" data-view="dispatch">⚡ 派单</button>` : ''}
        <button class="nav-pill ${state.mainView === 'ledger' ? 'active' : ''}" data-view="ledger">📊 10周台账</button>
        <button class="nav-pill ${state.mainView === 'review' ? 'active' : ''}" data-view="review">
          🔁 复习 ${dueCount > 0 ? `<span class="badge-count">${dueCount}</span>` : ''}
        </button>
        ${capabilityEnabled('telemetry') ? `<button class="nav-pill ${state.mainView === 'orca' ? 'active' : ''}" data-view="orca">
          🐳 Orca ${orcaAlertCount > 0 ? `<span class="badge-count">${orcaAlertCount}</span>` : ''}
        </button>` : ''}
        ${!standaloneMode && capabilityEnabled('hub') ? `<button class="nav-pill ${state.mainView === 'hub' ? 'active' : ''}" data-view="hub">🧩 共享</button>` : ''}
        <button class="nav-pill ${state.mainView === 'import' ? 'active' : ''}" data-view="import">📥 导入</button>
      </nav>
      <div class="topbar-right">
        <span class="route-chip" title="显式模型路由：prepareTurn 与四狼会诊都会带上此选择">
          <span class="route-dot ${selectedRoute?.available === false ? 'missing' : ''}"></span>🛣️
          <select id="modelRouteSelect" class="select-sm model-route-select" title="显式模型路由；未配置凭据的路线会禁用">
            ${routeOptions}
          </select>
        </span>
        <div class="stat-pill" title="总经验 ${xp.total} XP｜今日 +${xp.todayXp || 0} XP">
          <span>⚡ Lv.${xp.level}</span>
          <span class="xp-bar"><i style="width:${Math.round((xp.progress || 0) * 100)}%"></i></span>
          <span>${xp.total}</span>
        </div>
        <div class="stat-pill" title="连续学习天数">🔥 ${streak}天</div>
        <select id="threadModeSelect" class="select-sm" title="对话隔离策略：每课独立线程可防上下文污染与压缩">
          <option value="per_lesson" ${threadMode === 'per_lesson' ? 'selected' : ''}>🧵 每课独立线程</option>
          <option value="current" ${threadMode === 'current' ? 'selected' : ''}>💬 当前对话</option>
        </select>
        <select id="modeSelect" class="select-sm" title="导师教学风格">
          <option value="guide" ${mode === 'guide' ? 'selected' : ''}>🧭 引导</option>
          <option value="direct" ${mode === 'direct' ? 'selected' : ''}>⚡ 直讲</option>
          <option value="practice" ${mode === 'practice' ? 'selected' : ''}>🛠️ 实战</option>
          <option value="simple" ${mode === 'simple' ? 'selected' : ''}>🧩 大白话</option>
        </select>
        <button id="focusModeBtn" class="btn-sm focus-btn ${state.focusMode ? 'active' : ''}" title="专注阅读：一键收起右侧课表与顶部遥测栏，100% 视野看讲义">${state.focusMode ? '📖 退出专注' : '📖 专注'}</button>
        ${capabilityEnabled('dshImport') ? `<button id="syncDshBtn" class="btn-sm" title="从 DSH lookatstudy 无损同步最新课程与进度">🔄 同步DSH</button>` : ''}
        <button id="zoomOutBtn" class="btn-sm" title="缩小字号">A-</button>
        <button id="zoomInBtn" class="btn-sm" title="放大字号">A+</button>
      </div>
    </header>`;
}

function renderRail() {
  const cat = state.catalog;
  const course = getActiveCourse();
  const railCls = `rail ${state.drawerOpen ? 'open' : ''} ${state.railCollapsed || state.focusMode ? 'collapsed' : ''}`;
  if (!cat || !course) {
    return `<aside class="${railCls}"><div class="empty-state">从三节入门课开始 <button data-starter class="btn-primary">载入示例课程</button></div></aside>`;
  }

  const focusLessonId = state.focusDetail?.lesson?.id || cat.focus?.lessonId;
  const q = state.search.trim().toLowerCase();

  const sectionsHtml = (course.sections || [])
    .map((sec, sIdx) => {
      const secKey = `${course.id}:${sIdx}`;
      const collapsed = Boolean(state.collapsedSections[secKey]) && !q;
      const lessons = (sec.lessons || []).filter(
        (l) => !q || (l.title || '').toLowerCase().includes(q)
      );
      if (q && lessons.length === 0) return '';

      const lessonsHtml = collapsed
        ? ''
        : `<div class="lesson-list">${lessons
            .map((l) => {
              const isFocused = l.id === focusLessonId;
              const icon =
                l.kind === 'exam'
                  ? '🟣'
                  : l.status === 'mastered'
                  ? '👑'
                  : l.status === 'in_progress'
                  ? '🟢'
                  : l.status === 'available'
                  ? '📘'
                  : '🔒';
              const mPct = l.mastery == null ? 0 : Math.round(l.mastery * 100);
              return `
                <button class="lesson-row ${isFocused ? 'focused' : ''} ${l.status === 'locked' ? 'locked' : ''}" data-lesson-id="${esc(l.id)}">
                  <div class="lesson-row-top">
                    <span class="lesson-icon">${icon}</span>
                    <span class="lesson-name" title="${esc(l.title)}">${esc(l.title)}</span>
                  </div>
                  <div class="lesson-badges">
                    ${
                      l.mastery != null
                        ? `<span class="mini-bar ${mPct < 70 ? 'warn' : ''}"><i style="width:${mPct}%"></i></span><span style="font-size:10px;color:var(--tx-1)">${mPct}%</span>`
                        : ''
                    }
                    ${l.weakConcept ? `<span class="tag-xs tag-weak" title="最弱概念：${esc(l.weakConcept)}">⚡弱</span>` : ''}
                    ${l.hasFriction ? `<span class="tag-xs tag-weak" title="存在卡点记录">😣</span>` : ''}
                    ${l.isDue ? `<span class="tag-xs tag-due">到期</span>` : ''}
                    ${l.hasProposal ? `<span class="tag-xs tag-prop">提案</span>` : ''}
                    ${l.threadCount > 0 ? `<span class="tag-xs tag-exam" title="已开 ${l.threadCount} 条独立课时对话">🧵${l.threadCount}</span>` : ''}
                  </div>
                </button>`;
            })
            .join('')}</div>`;

      return `
        <div class="sec-block">
          <button class="sec-header" data-sec-key="${esc(secKey)}">
            <span>${collapsed ? '▸' : '▾'}</span>
            <span class="sec-title" title="${esc(sec.title)}">${esc(sec.title)}</span>
            <span class="sec-count">${sec.done}/${sec.total}</span>
          </button>
          ${lessonsHtml}
        </div>`;
    })
    .join('');

  return `
    <aside class="${railCls}">
      <div class="rail-head">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span style="font-size:11.5px;font-weight:700;color:var(--tx-1)">📑 课程目录（右侧）</span>
          <button id="closeRailBtn" class="btn-sm" title="收起右侧课表">✕</button>
        </div>
        <select id="courseSelect" class="course-select">
          ${cat.courses
            .map(
              (c) =>
                `<option value="${esc(c.id)}" ${c.id === course.id ? 'selected' : ''}>${esc(c.title)} (${c.progress.pct}%)</option>`
            )
            .join('')}
        </select>
        <div class="course-meta">
          <span>通关 ${course.progress.mastered}/${course.progress.total} 课</span>
          <span>掌握度 ${course.progress.pct}%</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${course.progress.pct}%"></div></div>
        <input id="railSearch" class="search-input" type="text" placeholder="🔍 搜索本课章节/标题..." value="${esc(state.search)}" />
      </div>
      <div class="rail-body">${sectionsHtml || '<div class="empty-state">无匹配课时</div>'}</div>
    </aside>`;
}

function renderLessonTab(detail) {
  const l = detail.lesson;
  const prop = detail.proposal && detail.proposal.status === 'pending' ? detail.proposal : null;
  const propHtml = prop
    ? `<div class="proposal-banner">
         <div>
           <h4>👑 导师提议本课提前毕业（掌握度 ${pct(prop.mastery)}）</h4>
           <p>${esc(prop.reason)}</p>
         </div>
         <div style="display:flex;gap:6px">
           <button class="btn-primary" id="approvePropBtn">✅ 同意毕业 (+40 XP)</button>
           <button class="btn-secondary" id="rejectPropBtn">继续打磨</button>
         </div>
       </div>`
    : '';

  const summaryHtml = l.summary
    ? `<div class="card" style="border-color:rgba(34,197,94,0.4)"><h3>📌 一句话通关总结</h3><div style="font-size:12.5px">${esc(l.summary)}</div></div>`
    : '';

  return `
    <div class="container-md">
      ${propHtml}
      ${summaryHtml}
      <div class="card md-body">
        ${l.body ? renderMarkdown(l.body) : '<div class="empty-state">本课暂无讲义正文，可直接点上方「让导师开讲这一课」。</div>'}
      </div>
    </div>`;
}

function renderConceptsTab(detail) {
  const l = detail.lesson;
  const concepts = l.concepts || [];
  const friction = l.friction || [];

  const frictionHtml = friction.length
    ? `<div class="card" style="border-color:rgba(245,158,11,0.5)">
         <h3>😣 本课卡点记录（${friction.length}）</h3>
         ${friction
           .map(
             (f) =>
               `<div style="font-size:12px;margin-bottom:6px;padding:6px 8px;background:var(--bg-0);border-radius:6px">
                  <span class="tag-xs tag-weak">${esc(f.category)}</span> ${esc(f.summary)}
                </div>`
           )
           .join('')}
       </div>`
    : '';

  if (concepts.length === 0) {
    return `
      <div class="container-md">
        ${frictionHtml}
        <div class="card empty-state">
          <p>本课尚未拆解知识组件（KC）。</p>
          <button class="btn-primary" id="defineKcPromptBtn">🧠 让 Antigravity 导师为本课拆解 3–6 个核心概念</button>
        </div>
      </div>`;
  }

  return `
    <div class="container-md">
      ${renderConceptSvg(l)}
      ${frictionHtml}
      <div class="kc-grid">
        ${concepts
          .map((c) => {
            const m = c.mastery;
            const mPct = m == null ? 0 : Math.round(m * 100);
            const cls = m != null && m >= 0.9 ? 'mastered' : m != null && m < 0.7 ? 'weak' : '';
            return `
              <div class="kc-card ${cls}">
                <div class="kc-top">
                  <span>${cls === 'weak' ? '⚡ ' : cls === 'mastered' ? '👑 ' : ''}${esc(c.title)}</span>
                  <span style="color:${cls === 'mastered' ? 'var(--brand)' : cls === 'weak' ? 'var(--amber)' : 'var(--blue)'}">${pct(m)}</span>
                </div>
                <div class="progress-track"><div class="progress-fill" style="width:${mPct}%;background:${cls === 'weak' ? 'var(--amber)' : 'var(--brand)'}"></div></div>
                <div class="kc-desc">${esc(c.description)}</div>
                <button class="btn-sm drill-kc-btn" data-kc-title="${esc(c.title)}">🎯 专攻这个概念</button>
              </div>`;
          })
          .join('')}
      </div>
    </div>`;
}

function renderNotesTab(detail) {
  const notes = (detail.lesson.notes || []).slice().reverse();
  const filtered =
    state.noteFilter === 'all' ? notes : notes.filter((n) => n.zone === state.noteFilter);

  const zoneLabel = { record: '核心要点', practice: '练习复盘', cue: '疑问卡点' };

  return `
    <div class="container-md">
      <div class="card note-form">
        <h3>📝 添加康奈尔笔记</h3>
        <div class="form-row">
          <select id="noteZoneInput" class="select-sm">
            <option value="record">📘 核心要点 (record)</option>
            <option value="cue">❓ 疑问卡点 (cue)</option>
            <option value="practice">✅ 练习复盘 (practice)</option>
          </select>
          <input id="noteTitleInput" class="input-field" style="flex:1" placeholder="笔记标题（如：幻觉和拒答的分界线）" />
        </div>
        <textarea id="noteTextInput" class="textarea-field" placeholder="写下你的理解、易错点或操作结论..."></textarea>
        <div style="display:flex;justify-content:flex-end">
          <button id="saveNoteBtn" class="btn-primary">💾 保存笔记</button>
        </div>
      </div>

      <div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap">
        ${['all', 'record', 'practice', 'cue']
          .map(
            (z) =>
              `<button class="btn-sm ${state.noteFilter === z ? 'btn-amber' : ''}" data-note-filter="${z}">
                ${z === 'all' ? `全部 (${notes.length})` : `${zoneLabel[z]} (${notes.filter((n) => n.zone === z).length})`}
              </button>`
          )
          .join('')}
      </div>

      ${
        filtered.length === 0
          ? '<div class="empty-state">该分区还没有笔记</div>'
          : filtered
              .map((n) => {
                const armed = state.armedDeleteNote === n.id;
                return `
                  <div class="note-item">
                    <div class="note-head">
                      <span class="note-zone zone-${esc(n.zone || 'record')}">${zoneLabel[n.zone] || n.zone}</span>
                      <strong style="flex:1;font-size:13px">${esc(n.title)}</strong>
                      <button class="btn-sm ${armed ? 'btn-danger' : ''} del-note-btn" data-note-id="${esc(n.id)}">
                        ${armed ? '再点确认删除' : '删除'}
                      </button>
                    </div>
                    <div style="font-size:12.5px;white-space:pre-wrap;color:var(--tx-0)">${esc(n.text)}</div>
                    ${n.quote ? `<div style="margin-top:6px;font-size:11.5px;color:var(--tx-1);border-left:2px solid var(--bd-0);padding-left:8px">原话：${esc(n.quote)}</div>` : ''}
                  </div>`;
              })
              .join('')
      }
    </div>`;
}

function renderBlackboardTab(detail) {
  const artifacts = (detail.artifacts || []).slice().reverse();
  if (artifacts.length === 0) {
    return `
      <div class="container-md">
        <div class="card empty-state">
          <p>本课黑板还没有互动产物（测验卡 / 对比表 / 流程图 / 代码导读）。</p>
          <button class="btn-primary" id="genQuizArtifactBtn">🎨 让导师往黑板出一道互动陷阱题 + 对比表</button>
        </div>
      </div>`;
  }

  return `
    <div class="container-md">
      ${artifacts
        .map((a) => {
          const d = a.data || {};
          const type = a.artifactType || d.artifactType || 'note';

          if (type === 'quiz' || type === 'guess') {
            const opts = d.options || [];
            const sel = state.quizSelections[a.id];
            const correctAns = d.answer || d.correctOption || null;
            return `
              <div class="card">
                <h3>${type === 'guess' ? '🤔 先猜后讲' : '🎯 互动测验卡'} · ${esc(a.title || d.title || '')}</h3>
                <div style="font-size:13px;font-weight:600">${esc(d.question || d.prompt || '')}</div>
                <div class="quiz-opts">
                  ${opts
                    .map((o) => {
                      const oid = typeof o === 'string' ? o : o.id;
                      const olabel = typeof o === 'string' ? o : `${o.id}. ${o.label}`;
                      let cls = '';
                      if (sel) {
                        if (correctAns && oid === correctAns) cls = 'correct';
                        else if (oid === sel) cls = correctAns ? 'wrong' : 'correct';
                      }
                      return `<button class="quiz-opt ${cls}" data-art-id="${esc(a.id)}" data-opt-id="${esc(oid)}" data-correct="${esc(correctAns || '')}" data-concept="${esc(d.concept || '')}" data-q="${esc(d.question || d.prompt || '')}">${esc(olabel)}</button>`;
                    })
                    .join('')}
                </div>
                ${
                  sel && (d.explanation || d.rationale)
                    ? `<div style="margin-top:10px;padding:8px 10px;background:var(--bg-0);border-radius:7px;font-size:12px;border-left:3px solid var(--brand)">💡 解析：${esc(d.explanation || d.rationale)}</div>`
                    : ''
                }
              </div>`;
          }

          if (type === 'compare') {
            const headers = d.headers || d.columns || [];
            const rows = d.rows || [];
            return `
              <div class="card md-body">
                <h3>📊 对比表 · ${esc(a.title || d.title || '')}</h3>
                <table>
                  ${headers.length ? `<thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>` : ''}
                  <tbody>${rows
                    .map((r) => `<tr>${(Array.isArray(r) ? r : Object.values(r)).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
                    .join('')}</tbody>
                </table>
              </div>`;
          }

          if (type === 'diagram') {
            return `
              <div class="card md-body">
                <h3>🗺️ 结构流程图 · ${esc(a.title || d.title || '')}</h3>
                <div class="code-wrap">
                  <div class="code-head"><span>mermaid</span><button class="btn-sm copy-code-btn" data-code="${esc(d.mermaid || '')}">复制源码</button></div>
                  <pre><code>${esc(d.mermaid || '')}</code></pre>
                </div>
              </div>`;
          }

          if (type === 'code') {
            return `
              <div class="card md-body">
                <h3>💻 代码导读 · ${esc(a.title || d.title || '')}</h3>
                <div class="code-wrap">
                  <div class="code-head"><span>${esc(d.language || 'code')}</span><button class="btn-sm copy-code-btn" data-code="${esc(d.code || '')}">复制代码</button></div>
                  <pre><code>${esc(d.code || '')}</code></pre>
                </div>
                ${d.explanation ? `<p style="font-size:12.5px;margin-top:8px">${esc(d.explanation)}</p>` : ''}
              </div>`;
          }

          return `<div class="card"><h3>📌 ${esc(a.title || type)}</h3><pre style="white-space:pre-wrap;font-size:12px">${esc(JSON.stringify(d, null, 2))}</pre></div>`;
        })
        .join('')}
    </div>`;
}

function renderLearningAiCard() {
  const route = currentModelRoute();
  const isHost = !route || route.kind === 'host' || route.id === 'host';
  const run = state.aiAskRun;
  const answer = run?.result?.answer || '';
  const turnId = state.aiAskTurnId || run?.turnId || run?.result?.turn?.id || '';
  return `<div class="card ai-run-card">
    <h3>🤖 向所选模型提问 <span class="tag-xs tag-prop">真实服务端调用</span></h3>
    <p style="font-size:12px;color:var(--tx-1);margin:0 0 8px">
      当前路由：<strong>${esc(route?.icon || '🏠')} ${esc(route?.label || '宿主模型')}</strong>${route?.model ? ` · ${esc(route.model)}` : ''}。
      页面只传路由别名，端点与密钥固定在服务端；${isHost ? '宿主模式会生成可复制的 turnId 任务，不会拨号。' : '点击后会真实调用该模型，可随时取消，失败不会静默换路由。'}
    </p>
    <input id="aiAskQuestion" class="input-field" placeholder="问一个本课问题，例如：为什么缓存会失效？" value="${esc(state.aiAskQuestion)}" />
    <div class="voice-dock-row" style="margin-top:6px">
      <button id="aiAskStartBtn" class="btn-primary" ${state.aiAskLoading ? 'disabled' : ''}>${
        state.aiAskLoading ? '⏳ 处理中...' : isHost ? '📋 生成宿主任务' : '🚀 真实提问所选模型'
      }</button>
      ${run?.status === 'running' ? '<button id="aiAskCancelBtn" class="btn-sm">⏹ 取消本次提问</button>' : ''}
      <span class="tag-xs ${run?.status === 'completed' ? 'tag-mastered' : run?.status === 'running' ? 'tag-due' : 'tag-prop'}">${runStatusLabel(run?.status)}</span>
    </div>
    ${state.aiAskError ? `<div class="capability-gate" style="margin-top:8px">⚠️ ${esc(state.aiAskError)}</div>` : ''}
    ${
      state.aiAskHostTask
        ? `<div class="ai-host-task">
             <div class="ai-host-task-head"><strong>宿主任务</strong><span class="tag-xs tag-prop">turnId：${esc(turnId)}</span></div>
             <pre class="wolf-prompt-pre" id="aiAskHostPre">${esc(state.aiAskHostTask)}</pre>
             <div class="voice-dock-row">
               <button id="aiAskCopyTaskBtn" class="btn-sm">📋 复制带 turnId 的任务</button>
               <span class="tag-xs tag-prop">revision=${esc(state.aiAskTurnRevision ?? 0)}</span>
             </div>
             <textarea id="aiAskManual" class="textarea-field" placeholder="把宿主的回答粘贴到这里，再人工回填...">${esc(state.aiAskManual)}</textarea>
             <div class="voice-dock-row"><button id="aiAskManualSubmitBtn" class="btn-secondary">✅ 人工回填答案</button></div>
           </div>`
        : ''
    }
    ${
      answer
        ? `<div class="ai-result"><div class="synthesis-verdict">模型回答</div><pre class="wolf-result-pre">${esc(answer)}</pre>
             ${turnId ? `<div class="tag-xs tag-prop">已持久化回合 ${esc(turnId)}</div>` : ''}</div>`
        : ''
    }
  </div>`;
}

function renderLearnView() {
  const detail = state.focusDetail;
  if (!detail) {
    return `
      <div class="workspace">
        <main class="stage"><div class="empty-state">请从右侧选择一节课开始学习</div></main>
        ${renderRail()}
      </div>`;
  }
  const l = detail.lesson;
  const threads = detail.threads || [];
  const threadMode = state.catalog?.threadMode || 'per_lesson';
  const mPct = l.mastery == null ? null : Math.round(l.mastery * 100);
  const chipCls = mPct == null ? '' : mPct >= 90 ? 'high' : mPct < 70 ? 'mid' : '';

  const threadPopoverHtml = state.threadMenuOpen
    ? `<div class="thread-popover">
         <div class="thread-popover-head">
           <span>🧵 本课独立线程 (${threads.length})</span>
           <button class="btn-sm" id="closeThreadMenuBtn">✕</button>
         </div>
         ${
           threads.length === 0
             ? `<div style="font-size:11.5px;color:var(--tx-1);margin-bottom:8px">本课还没有专属独立线程。点下方按钮即可切出一条全新干净的对话，彻底隔离上下文。</div>`
             : threads
                 .map((t) => {
                   const dt = t.createdAt ? new Date(t.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
                   return `
                     <div class="thread-item">
                       <div class="thread-item-info">
                         <div class="thread-item-title" title="${esc(t.title)}">${esc(t.title)}</div>
                         <div class="thread-item-meta">${esc(dt)} · ${esc(t.conversationId.slice(0, 8))}</div>
                       </div>
                       <button class="btn-sm jump-thread-btn" data-cid="${esc(t.conversationId)}" data-title="${esc(t.title)}" title="发送可点击跳转卡片到当前对话">打开</button>
                     </div>`;
                 })
                 .join('')
         }
         <button class="btn-primary" id="newLessonThreadBtn" style="width:100%;justify-content:center">＋ 为本课新开独立线程</button>
       </div>`
    : '';

  let bodyHtml = '';
  if (state.subTab === 'lesson') bodyHtml = renderLessonTab(detail);
  else if (state.subTab === 'concepts') bodyHtml = renderConceptsTab(detail);
  else if (state.subTab === 'notes') bodyHtml = renderNotesTab(detail);
  else if (state.subTab === 'blackboard') bodyHtml = renderBlackboardTab(detail);

  return `
    <div class="workspace">
      <main class="stage">
        <div class="stage-header">
          <div class="stage-title-row">
            <h2 class="stage-title">${esc(l.title)}</h2>
            <div class="thread-wrap">
              <button id="threadChipBtn" class="btn-sm" title="查看或新建本课专属独立对话线程">🧵 ${threads.length} 条对话</button>
              ${threadPopoverHtml}
            </div>
            <span class="mastery-chip ${chipCls}">掌握度：${pct(l.mastery)}</span>
            <button id="drawerToggleBtn" class="btn-sm" title="展开或收起右侧课表目录">📑 ${state.railCollapsed || state.focusMode ? '展开课表' : '收起课表'}</button>
          </div>
          <div class="action-bar">
            <button class="btn-primary" id="askTeachBtn">${threadMode === 'per_lesson' ? '🧵 新线程开讲这一课' : '🎓 让导师开讲这一课'}</button>
            <button class="btn-secondary" id="askQuizBtn">🎯 考考我${l.weakestConcept ? `（⚡${esc(l.weakestConcept.title)}）` : ''}</button>
            ${capabilityEnabled('voice') ? `<button class="btn-secondary ${state.voiceOpen ? 'active' : ''}" id="toggleVoiceDockBtn" style="border-color:rgba(59,130,246,0.55);color:#93c5fd" title="展开/收起工作台内置「口述直连 Antigravity」语音条（纯听写不乱插嘴，大脑100%是导师）">🎙️ 口述直连导师</button>` : ''}
            ${capabilityEnabled('interview') ? `<button class="btn-secondary ${state.callOpen || state.callActive ? 'active' : ''}" id="toggleCallDockBtn" style="border-color:rgba(16,185,129,0.55);color:#6ee7b7" title="全双工电话模拟面试（戴耳机免按键、支持随时插话打断）">📞 电话面试${state.callActive ? ' ●' : ''}</button>` : ''}
            <button class="btn-secondary btn-amber" id="askSimpleBtn">🧩 卡住了·切大白话</button>
            <button class="btn-secondary" id="askPracticeBtn">🛠️ 动手实操</button>
          </div>
          ${
            state.voiceOpen && capabilityEnabled('voice')
              ? `<div class="voice-dock ${state.voiceRecording ? 'recording' : ''}">
                   <div class="voice-dock-row">
                     <button id="voiceRecMainBtn" class="voice-rec-btn ${state.voiceRecording ? 'recording' : state.voiceBusy ? 'busy' : ''}" ${state.voiceBusy ? 'disabled' : ''}>
                       ${
                         state.voiceRecording
                           ? `⏹ 说完直发导师 · <span id="voiceTimerLabel">${formatVoiceClock(state.voiceElapsedSec)}</span>`
                           : state.voicePhase === 'starting'
                           ? '⏳ 开启麦克风...'
                           : state.voicePhase === 'transcribing'
                           ? '⚡ 正在收尾直发...'
                           : '🎙️ 开始口述思路（边说边转 · 最长6分钟）'
                       }
                     </button>
                     ${state.voiceRecording ? `<button id="voiceCancelBtn" class="btn-sm">🚫 取消</button>` : ''}
                     <label class="voice-check" title="说完 0.2 秒自动直发给当前对话的 Antigravity 导师">
                       <input type="checkbox" id="voiceAutoSendChk" ${state.voiceAutoSend ? 'checked' : ''} />
                       ⚡ 听写完直发导师
                     </label>
                     <label class="voice-check" title="让 Antigravity 回复完 0.5 秒流式念出 2 句核心大白话点拨">
                       <input type="checkbox" id="voiceSpeakChk" ${state.voiceSpeakReply ? 'checked' : ''} />
                       🔊 流式念评语
                     </label>
                     <button id="voiceSpeakLocalBtn" class="btn-sm" title="用浏览器本地扬声器念出转写文字，不产生 API 费用">🔈 本地播报</button>
                     <button id="voiceCancelSpeakBtn" class="btn-sm" ${state.speechPlaying ? '' : 'disabled'} title="立刻取消本地播报">⏹ 取消播报</button>
                     <button id="voiceMuteBtn" class="btn-sm" title="立刻静音打断服务端耳机播报 (<5ms)">⏹ 静音</button>
                   </div>
                   ${
                     state.voiceRecording
                       ? `<div class="voice-live-row" id="voiceLiveBox">
                            <span id="voiceStreamBadge" class="voice-stream-badge">${state.voiceStreamState === 'streaming' ? '⚡ 边说边转中' : '🔗 连接流式识别...'}</span>
                            <div class="voice-level-bar" title="耳机麦克风实时收音量"><i id="voiceLevelFill" style="width:${Math.max(4, state.voiceMicLevel)}%"></i></div>
                            <div id="voiceLiveText" class="voice-live-text">${esc(state.voiceLiveText || '🎙️ 请直接开口讲思路，实时字幕会边说边出...')}</div>
                          </div>`
                       : ''
                   }
                   ${
                     state.voiceError
                       ? `<div class="voice-err-row">
                            <span class="voice-err-text">⚠️ ${esc(state.voiceError)}</span>
                            ${state.voiceCanRetry && !state.voiceRecording && !state.voiceBusy ? `<button id="voiceRetryBtn" class="btn-sm voice-retry-btn">🔁 重试听写（不丢录音）</button>` : ''}
                          </div>`
                       : ''
                   }
                   ${
                     state.voiceTranscript
                       ? `<div class="voice-transcript-row">
                            <input id="voiceTranscriptInput" class="voice-transcript-input" value="${esc(state.voiceTranscript)}" placeholder="口述转写结果..." />
                            <button id="voiceSendManualBtn" class="btn-sm" style="border-color:var(--brand);color:var(--brand)">发给导师 ↵</button>
                          </div>`
                       : ''
                   }
                 </div>`
              : ''
          }
          ${
            (state.callOpen || state.callActive) && capabilityEnabled('interview')
              ? `<div class="voice-dock ${state.callActive ? 'recording' : ''}" style="border-color:rgba(16,185,129,0.45);margin-top:8px">
                   <div class="voice-dock-row">
                     ${
                       state.callActive
                         ? `<button id="callHangupBtn" class="voice-rec-btn recording" ${state.callBusy ? 'disabled' : ''}>📵 挂断并交导师复盘 · <span id="callTimerLabel">${formatVoiceClock(state.callElapsedSec)}</span></button>
                            <button id="callMuteBtn" class="btn-sm">${state.callMuted ? '🎙️ 取消静音' : '🔇 麦静音'}</button>`
                         : `<button id="callDialBtn" class="voice-rec-btn" style="border-color:rgba(16,185,129,0.65);color:#6ee7b7" ${state.callBusy ? 'disabled' : ''}>${state.callBusy ? '⏳ 正在接通...' : '📞 拨号开面（全双工免按键）'}</button>
                   <button class="btn-sm" id="callHangupPreview" disabled>📵 挂断</button>
                            <select id="callTrackSelect" class="btn-sm" style="background:rgba(15,23,42,0.8);color:#e2e8f0;border:1px solid rgba(148,163,184,0.3)">
                              <option value="delivery" ${state.callTrack === 'delivery' ? 'selected' : ''}>下沉切入线：AI售前/实施</option>
                              <option value="fde" ${state.callTrack === 'fde' ? 'selected' : ''}>向上爬坡线：FDE/应用开发</option>
                            </select>`
                     }
                     <span id="callPhaseLabel" class="voice-stream-badge" style="border-color:rgba(16,185,129,0.4);color:#6ee7b7">${callPhaseLabel(state.callPhase)}</span>
                   </div>
                   ${
                     state.callActive || (state.callTurns && state.callTurns.length > 0)
                       ? `<div class="voice-live-row" style="flex-direction:column;align-items:stretch;gap:6px">
                            ${state.callActive ? `<div class="voice-level-bar" title="耳机麦克风实时收音量"><i id="callLevelFill" style="width:${Math.max(4, state.callMicLevel)}%"></i></div>` : ''}
                            <div id="callLogBox" style="max-height:130px;overflow-y:auto;padding:6px 8px;border-radius:8px;background:rgba(15,23,42,0.55)">${renderCallLogHtml()}</div>
                          </div>`
                       : ''
                   }
                   ${
                     state.callError
                       ? `<div class="voice-err-row"><span class="voice-err-text">⚠️ ${esc(state.callError)}</span></div>`
                       : ''
                   }
                 </div>`
              : ''
          }
        </div>
        <div class="subtabs">
          <button class="subtab ${state.subTab === 'lesson' ? 'active' : ''}" data-subtab="lesson">📘 讲解</button>
          <button class="subtab ${state.subTab === 'concepts' ? 'active' : ''}" data-subtab="concepts">🕸 概念图 (${(l.concepts || []).length})</button>
          <button class="subtab ${state.subTab === 'notes' ? 'active' : ''}" data-subtab="notes">📝 笔记 (${(l.notes || []).length})</button>
          <button class="subtab ${state.subTab === 'blackboard' ? 'active' : ''}" data-subtab="blackboard">🎨 黑板 (${(detail.artifacts || []).length})</button>
        </div>
        <div class="stage-scroll">${renderLearningAiCard()}${bodyHtml}</div>
      </main>
      ${renderRail()}
    </div>`;
}

function renderLedgerView() {
  const ledger = state.catalog?.ledger;
  if (!ledger) {
    return `<div class="stage-scroll"><div class="container-md card empty-state">未检测到 10 周实操台账（工作区/course-progress.json）</div></div>`;
  }

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="card">
          <h3>🎯 ${esc(ledger.goal || 'AI 转行 10 周实操台账')}</h3>
          <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--tx-1);margin-bottom:6px">
            <span>已完成 ${ledger.stats.done}/${ledger.stats.total} 项（${ledger.stats.pct}%）· 阻塞 ${ledger.stats.blocked} 项</span>
            <span>更新于 ${esc(ledger.updated)}</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${ledger.stats.pct}%"></div></div>
        </div>

        ${ledger.weeks
          .map(
            (w) => `
            <div class="week-card ${esc(w.status)}">
              <div class="week-head">
                <span class="tag-xs ${w.status === 'done' ? 'tag-mastered' : w.status === 'doing' ? 'tag-weak' : 'tag-prop'}">${esc(w.w)}</span>
                <strong style="flex:1;font-size:13.5px">${esc(w.name)}</strong>
                <span style="font-size:11.5px;color:var(--tx-1)">${w.items.filter((i) => i.status === 'done').length}/${w.items.length}</span>
              </div>
              ${w.note ? `<div style="font-size:11.5px;color:var(--tx-1);margin-bottom:8px">${esc(w.note)}</div>` : ''}
              ${w.items
                .map((it) => {
                  const icon = it.status === 'done' ? '✅' : it.status === 'blocked' ? '⛔' : '⬜';
                  const nextStatus = it.status === 'done' ? 'pending' : 'done';
                  return `
                    <div class="ledger-item">
                      <button class="btn-sm ledger-toggle-btn" data-week="${esc(w.w)}" data-idx="${it.index}" data-next="${nextStatus}" title="点击切换完成状态">${icon}</button>
                      <div class="ledger-item-body">
                        <div class="ledger-item-title" style="${it.status === 'done' ? 'text-decoration:line-through;color:var(--tx-1)' : ''}">${esc(it.title)}</div>
                        ${it.note ? `<div class="ledger-item-note">${esc(it.note)}</div>` : ''}
                      </div>
                      <button class="btn-sm ledger-do-btn" data-week="${esc(w.w)}" data-title="${esc(it.title)}">🛠️ 带我做</button>
                    </div>`;
                })
                .join('')}
            </div>`
          )
          .join('')}
      </div>
    </div>`;
}

function renderReviewView() {
  const list = state.catalog?.dueReviews || [];
  const dueOnly = list.filter((x) => x.isDue);

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="card">
          <h3>🔁 FSRS-5 间隔重复复习队列</h3>
          <div style="font-size:12.5px;color:var(--tx-1)">
            当前到期 <strong>${dueOnly.length}</strong> 项，队列总计 ${list.length} 项（按记忆提取率 R 从低到高自动排序）。
            先闭卷回忆每个概念，再点「揭晓」并按真实掌握程度打分。
          </div>
        </div>

        ${
          list.length === 0
            ? '<div class="card empty-state">目前还没有排入复习的课时。课时掌握度达到 90% 或通过费曼毕业提案后，会自动进入 FSRS 复习队列。</div>'
            : list
                .map((r) => {
                  const revealed = Boolean(state.revealedReviewIds[r.lessonId]);
                  const rPct = Math.round((r.retrievability || 0) * 100);
                  return `
                    <div class="review-card">
                      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
                        <span class="tag-xs ${r.isDue ? 'tag-due' : 'tag-mastered'}">${r.isDue ? '已到期' : '计划中'}</span>
                        <strong style="flex:1;font-size:14px">${esc(r.lessonTitle)}</strong>
                        <span style="font-size:11.5px;color:var(--tx-1)">记忆提取率 R ≈ ${rPct}% · 间隔 ${r.intervalDays} 天</span>
                      </div>
                      <div style="font-size:11.5px;color:var(--tx-1);margin-bottom:8px">${esc(r.courseTitle)} › ${esc(r.sectionTitle)}</div>
                      ${
                        !revealed
                          ? `<div style="display:flex;gap:8px;flex-wrap:wrap">
                               <button class="btn-primary reveal-review-btn" data-lid="${esc(r.lessonId)}">👁️ 揭晓要点与概念</button>
                               <button class="btn-secondary oral-review-btn" data-lid="${esc(r.lessonId)}" data-title="${esc(r.lessonTitle)}">🗣️ 让导师口头抽查这课</button>
                             </div>`
                          : `<div style="padding:10px;background:var(--bg-0);border-radius:8px;font-size:12.5px">
                               ${r.summary ? `<div style="margin-bottom:8px"><strong>总结：</strong>${esc(r.summary)}</div>` : ''}
                               ${
                                 r.concepts?.length
                                   ? r.concepts
                                       .map(
                                         (c) =>
                                           `<div style="margin-bottom:4px">• <strong>${esc(c.title)}</strong>：${esc(c.description)}</div>`
                                       )
                                       .join('')
                                   : '<div>请回忆本课的核心步骤与常见坑点。</div>'
                               }
                             </div>
                             <div class="fsrs-btns">
                               <button class="fsrs-btn r1" data-lid="${esc(r.lessonId)}" data-rating="1">1 重来 (Again)</button>
                               <button class="fsrs-btn r2" data-lid="${esc(r.lessonId)}" data-rating="2">2 困难 (Hard)</button>
                               <button class="fsrs-btn r3" data-lid="${esc(r.lessonId)}" data-rating="3">3 良好 (Good)</button>
                               <button class="fsrs-btn r4" data-lid="${esc(r.lessonId)}" data-rating="4">4 简单 (Easy)</button>
                             </div>`
                      }
                    </div>`;
                })
                .join('')
        }
      </div>
    </div>`;
}

function renderTelemetryStripInner() {
  const tele = state.telemetry;
  const orca = tele?.orca;
  const quotas = tele?.quotas || [];
  const spend = tele?.todaySpend;

  const dotCls = !tele
    ? ''
    : !orca?.online
    ? 'offline'
    : orca.summary.running > 0
    ? 'running'
    : 'online';

  const orcaText = !tele
    ? state.telemetryLoading
      ? '正在连接 Orca 与额度接口...'
      : state.telemetryError
      ? '⚠️ 遥测连接异常（点 ↻ 重试）'
      : 'Orca 待探测'
    : !orca.online
    ? 'Orca 离线'
    : orca.summary.running > 0
    ? `Orca 运行中 ${orca.summary.running} · 共 ${orca.summary.total} 任务`
    : orca.summary.unread > 0
    ? `Orca 待审阅 ${orca.summary.unread} · 共 ${orca.summary.total} 任务`
    : `Orca 在线 · ${orca.summary.total} 工作树`;

  const topWts = (orca?.worktrees || []).slice(0, 3);
  const wtChipsHtml = topWts
    .map(
      (w) => `
      <button class="wt-mini-chip ${esc(w.badge)} open-orca-btn" title="${esc(w.name)}${w.primaryAgent?.title ? '：' + w.primaryAgent.title : ''}">
        <span>${esc(w.name)}</span>
        <span class="wt-mini-tag">${esc(w.badgeLabel)}</span>
      </button>`
    )
    .join('');

  const quotaRowHtml = state.quotaStripOpen
    ? `<div class="tele-row quota-row">
        ${
          quotas.length === 0
            ? `<span style="font-size:11px;color:var(--tx-1)">${
                state.telemetryLoading
                  ? '⏳ 正在拉取各模型余额与额度...'
                  : state.telemetryError
                  ? `⚠️ ${esc(state.telemetryError)}`
                  : '暂无模型额度数据，点右上角 ↻ 刷新'
              }</span>`
            : quotas
                .map((q) => {
                  const barVal = typeof q.barPercent === 'number' ? q.barPercent : q.usedPercent;
                  const showBar = typeof barVal === 'number' && q.kind === 'percent';
                  return `
                    <button class="quota-pill ${esc(q.status)} open-orca-btn" title="${esc(q.detail || q.source)}">
                      <span class="qp-name">${esc(q.icon)} ${esc(q.label)}</span>
                      ${showBar ? `<span class="qp-bar"><i style="width:${Math.max(4, Math.min(100, barVal))}%"></i></span>` : ''}
                      <span class="qp-val">${esc(q.valueText)}</span>
                      ${q.subText ? `<span class="qp-sub">${esc(q.subText)}</span>` : ''}
                    </button>`;
                })
                .join('')
        }
      </div>`
    : '';

  return `
    <div class="telemetry-strip">
      <div class="tele-row">
        <button class="tele-orca-btn open-orca-btn" title="打开 Orca 实时任务监控与多模型额度中心">
          <span class="pulse-dot ${dotCls}"></span>
          <span>${esc(orcaText)}</span>
        </button>
        <div class="tele-chips">${wtChipsHtml}</div>
        <div class="tele-actions">
          ${
            spend && spend.calls > 0
              ? `<span class="tele-btn" title="今日本地 router.py 调用 ${spend.calls} 次">💰 今日 ¥${spend.costCny.toFixed(2)}</span>`
              : ''
          }
          <button id="refreshTeleBtn" class="tele-btn" title="绕过缓存立即直查 Orca 与各家余额">${
            state.telemetryLoading ? '⏳' : '↻'
          } 刷新</button>
          <button id="toggleQuotaStripBtn" class="tele-btn" title="折叠或展开模型额度条">${
            state.quotaStripOpen ? '▴ 额度' : '▾ 额度'
          }</button>
        </div>
      </div>
      ${quotaRowHtml}
    </div>`;
}

function renderOrcaView() {
  const tele = state.telemetry;
  const orca = tele?.orca;
  const quotas = tele?.quotas || [];
  const spend = tele?.todaySpend || { tokens: 0, costCny: 0, calls: 0 };
  const allWts = orca?.worktrees || [];

  const filteredWts = allWts.filter((w) => {
    if (state.orcaFilter === 'active') return w.isRunning || w.unread || w.badge === 'error';
    if (state.orcaFilter === 'agents') return w.agentCount > 0;
    return true;
  });

  const checkedText = tele?.checkedAt
    ? `更新于 ${new Date(tele.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })}（${formatRelTime(tele.checkedAt)}）`
    : '尚未同步';

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="orca-head">
          <div>
            <h2>🐳 Orca 实时监控 & 多模型额度中心</h2>
            <div style="font-size:11.5px;color:var(--tx-1)">${esc(checkedText)} · 数据直读本机 <code>orca</code> CLI + Moonshot 官方余额 + 本地记账（零对话 Token 消耗）</div>
          </div>
          <button id="forceRefreshOrcaBtn" class="btn-primary">${state.telemetryLoading ? '⏳ 刷新中...' : '↻ 立即刷新实测'}</button>
        </div>

        <div class="orca-kpi-grid">
          <div class="orca-kpi">
            <div class="orca-kpi-label">Orca 运行态</div>
            <div class="orca-kpi-val ${orca?.online ? 'ok' : 'danger'}">${!tele ? (state.telemetryError ? '⚠️ 连接异常' : '探测中') : orca?.online ? '🟢 在线' : '🔴 离线'}</div>
          </div>
          <div class="orca-kpi">
            <div class="orca-kpi-label">运行中 / 待审阅</div>
            <div class="orca-kpi-val ${(orca?.summary?.running || 0) + (orca?.summary?.unread || 0) > 0 ? 'warn' : ''}">${orca?.summary?.running || 0} / ${orca?.summary?.unread || 0}</div>
          </div>
          <div class="orca-kpi">
            <div class="orca-kpi-label">活跃工作树</div>
            <div class="orca-kpi-val">${orca?.summary?.total || 0}</div>
          </div>
          <div class="orca-kpi">
            <div class="orca-kpi-label">今日本地 API 消耗</div>
            <div class="orca-kpi-val">¥${Number(spend.costCny || 0).toFixed(2)}</div>
          </div>
        </div>

        <h3 style="margin:0 0 8px;font-size:13.5px">📊 各模型实时额度与余额（Orca 同款视图）</h3>
        <div class="quota-card-grid">
          ${
            quotas.length === 0
              ? `<div class="card" style="grid-column:1/-1;color:var(--tx-1)">${
                  state.telemetryLoading
                    ? '⏳ 正在探测各模型额度接口...'
                    : state.telemetryError
                    ? `⚠️ 拉取失败：${esc(state.telemetryError)}（请重载 study-studio MCP 后点右上角刷新）`
                    : '暂无数据，请点击右上角「立即刷新实测」。'
                }</div>`
              : quotas
                  .map((q) => {
                    const barVal = typeof q.barPercent === 'number' ? q.barPercent : q.usedPercent;
                    const showPctBar = typeof barVal === 'number' && q.kind === 'percent';
                    const showBalBar = typeof q.balance === 'number' && q.kind === 'balance';
                    const balPct = showBalBar ? Math.max(6, Math.min(100, Math.round((q.balance / 50) * 100))) : 0;
                    return `
                      <div class="quota-card ${esc(q.status)}">
                        <div class="qc-top">
                          <span class="qc-title">${esc(q.icon)} ${esc(q.label)}</span>
                          <span class="qc-src">${esc(q.source)}</span>
                        </div>
                        <div class="qc-metric">${esc(q.valueText)}</div>
                        ${showPctBar ? `<div class="qc-bar"><i style="width:${Math.max(3, Math.min(100, barVal))}%"></i></div>` : ''}
                        ${showBalBar ? `<div class="qc-bar"><i style="width:${balPct}%"></i></div>` : ''}
                        <div class="qc-detail">${esc(q.detail || q.subText || '')}</div>
                      </div>`;
                  })
                  .join('')
          }
        </div>

        <div class="wt-filter-row">
          <h3 style="margin:0;font-size:13.5px">🌿 Orca 工作树与代理进度</h3>
          <div class="nav-pills">
            <button class="nav-pill orca-filter-btn ${state.orcaFilter === 'all' ? 'active' : ''}" data-of="all">全部 (${allWts.length})</button>
            <button class="nav-pill orca-filter-btn ${state.orcaFilter === 'active' ? 'active' : ''}" data-of="active">进行中/待审 (${allWts.filter((w) => w.isRunning || w.unread || w.badge === 'error').length})</button>
            <button class="nav-pill orca-filter-btn ${state.orcaFilter === 'agents' ? 'active' : ''}" data-of="agents">含代理记录 (${allWts.filter((w) => w.agentCount > 0).length})</button>
          </div>
        </div>

        ${
          !orca?.online && tele
            ? `<div class="card" style="color:var(--tx-1)">⚠️ 当前未检测到运行中的 Orca：${esc(orca?.error || '请先打开桌面端 Orca')}</div>`
            : filteredWts.length === 0
            ? `<div class="card" style="color:var(--tx-1)">当前筛选条件下没有工作树记录。</div>`
            : filteredWts
                .map((w) => {
                  const ag = w.primaryAgent;
                  return `
                    <div class="wt-card ${esc(w.badge)}">
                      <div class="wt-card-top">
                        <div class="wt-name-wrap">
                          <span class="wt-name">${esc(w.name)}</span>
                          <span class="wt-badge ${esc(w.badge)}">${esc(w.badgeLabel)}</span>
                          ${ag ? `<span class="wt-badge">${esc(ag.type)}</span>` : ''}
                          ${w.childCount > 0 ? `<span class="wt-badge">🌲 ${w.childCount} 子工作树</span>` : ''}
                        </div>
                        <span style="font-size:11px;color:var(--tx-1)">${w.lastActivityAt ? `活跃于 ${formatRelTime(w.lastActivityAt)}` : ''}</span>
                      </div>
                      <div class="wt-meta">
                        ${w.branch ? `<span>分支 <code>${esc(w.branch)}</code></span>` : ''}
                        ${w.path ? `<span>目录 <code>${esc(w.path)}</code></span>` : ''}
                      </div>
                      ${
                        ag?.title || ag?.lastMessage
                          ? `<div class="wt-msg">
                              ${ag.title ? `<div style="font-weight:600;margin-bottom:3px">📌 ${esc(ag.title)}</div>` : ''}
                              ${ag.lastMessage ? `<div style="color:var(--tx-1)">${esc(ag.lastMessage)}</div>` : ''}
                            </div>`
                          : ''
                      }
                      <div class="wt-actions">
                        ${w.path ? `<button class="btn-sm copy-wt-path-btn" data-path="${esc(w.path)}">📋 复制路径</button>` : ''}
                        <button class="btn-sm ask-wt-summary-btn" data-wt-name="${esc(w.name)}" data-wt-path="${esc(w.path)}">💬 让主控查进度/验收</button>
                      </div>
                    </div>`;
                })
                .join('')
        }
      </div>
    </div>`;
}

function renderDispatchView() {
  const ds = state.dispatch;
  if (!ds) {
    return `<div class="stage-scroll"><div class="container-md"><div class="card">${
      state.dispatchLoading ? '⏳ 正在加载文件总线与派单台...' : state.dispatchError ? `⚠️ ${esc(state.dispatchError)}` : '正在初始化派单台...'
    }</div></div></div>`;
  }

  const room = ds.activeRoom;
  const rooms = ds.rooms || [];
  const turns = room?.turns || [];
  const dels = room?.deliverables || [];
  const caps = ds.capsules || [];
  const activeCaps = room?.activeCapsules || [];
  const providers = ds.providers || [];
  const presets = ds.presets || [];
  const pctBudget = Math.min(100, Math.round(((room?.injectedTokens || 0) / (room?.tokenLimit || 1200)) * 100));

  const currentDel = dels.find((d) => d.file === state.selectedArtifact) || dels[0] || null;

  return `
    <div class="dispatch-shell">
      <div class="dispatch-main">
        <div class="dispatch-toolbar">
          <div class="dispatch-toolbar-row">
            <select id="dispatchRoomSelect" class="select-sm" style="max-width:220px;font-weight:700">
              ${rooms
                .map(
                  (r) =>
                    `<option value="${esc(r.id)}" ${r.id === ds.activeRoomId ? 'selected' : ''}>🗂️ ${esc(r.title)} (${r.turnCount || 0}轮)</option>`
                )
                .join('')}
            </select>
            <button id="toggleNewRoomBtn" class="btn-sm">＋ 新房间</button>
            <button id="redTeamBtn" class="btn-sm" ${state.dispatchSending || turns.length === 0 ? 'disabled' : ''} title="自动挑选与上一轮不同厂商的模型独立挑刺 1 轮">🔍 异构挑刺</button>
            <button id="chiefReviewBtn" class="btn-sm" ${turns.length === 0 ? 'disabled' : ''} title="只把 SUMMARY.md 和最新落盘文件路径发给 Antigravity 主控验收，零上下文污染">⚡ 交主控验收</button>
            <button id="archiveKbBtn" class="btn-sm" ${turns.length === 0 ? 'disabled' : ''} title="归档到 工作区/kb/raw\\">📥 归档原料箱</button>
            <button id="exportOrcaBtn" class="btn-sm" title="导出 ORCA_TASK.md 转交 Orca 独立分支做大工程">🚀 导 ORCA</button>
          </div>
          ${
            state.newRoomOpen
              ? `<div class="dispatch-toolbar-row">
                   <input id="newRoomTitleInput" class="search-input" style="max-width:260px" placeholder="输入新议题名（如：抖音口播文案 / 报价小工具）..." />
                   <button id="confirmNewRoomBtn" class="btn-primary">创建</button>
                   <button id="cancelNewRoomBtn" class="btn-sm">取消</button>
                 </div>`
              : ''
          }
          <div class="preset-row">
            <span style="font-size:10.5px;color:var(--tx-2);white-space:nowrap">快捷预设：</span>
            ${presets
              .map(
                (p) =>
                  `<button class="preset-pill" data-preset-id="${esc(p.id)}" title="一键填入 ${esc(p.label)} 模板">${esc(p.icon)} ${esc(p.label)}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="dispatch-turns" id="dispatchTurnsBox">
          ${
            turns.length === 0
              ? `<div class="card empty-state">
                   <h3 style="margin:0 0 6px">⚡ 总包派单台已就绪（零上下文污染）</h3>
                   <p style="font-size:12px;margin:0">选下方 <code>@dsh</code> / <code>@qwen</code> / <code>@kimi</code> / <code>@glm</code> 直接派活；每次无状态冷启动，只注入右侧勾选的背景胶囊（≤1200 tok）。<br>产出 <code>\`\`\`html</code> 小工具时，右侧会自动提取并支持一键浏览器预览或存入 <code>工作区/apps\\</code>。</p>
                 </div>`
              : turns
                  .map(
                    (t) => `
                      <div class="turn-card ${esc(t.role)} ${t.mode === 'redteam' ? 'redteam' : ''}">
                        <div class="turn-head">
                          <span class="turn-who">
                            ${esc(t.label)}
                            ${t.mode === 'redteam' ? `<span class="wt-badge unread">异构红队 1 轮</span>` : ''}
                            ${t.deliverable ? `<button class="btn-sm select-del-btn" data-file="${esc(t.deliverable)}">🖼️ 查看交付件 ${esc(t.deliverable)}</button>` : ''}
                          </span>
                          <span class="turn-meta">
                            ${esc(t.file)}${t.tokens ? ` · ${t.tokens} tok` : ''}${t.costCny ? ` · ¥${t.costCny.toFixed(4)}` : ''}${t.seconds ? ` · ${t.seconds}s` : ''}
                          </span>
                        </div>
                        <div class="md-body">${renderMarkdown(t.body)}</div>
                      </div>`
                  )
                  .join('')
          }
          ${
            state.dispatchSending
              ? `<div class="card" style="border-color:var(--blue);color:var(--blue)">⏳ 正在通过文件总线无状态调度 <strong>@${esc(state.dispatchTarget)}</strong> 执行中（零聊天窗口 Token 消耗）...</div>`
              : ''
          }
        </div>

        <div class="dispatch-composer">
          <div class="target-pills">
            <span style="font-size:11px;color:var(--tx-1)">派给谁：</span>
            ${providers
              .map(
                (p) =>
                  `<button class="target-pill ${state.dispatchTarget === p.id ? 'active' : ''}" data-target="${esc(p.id)}" title="${esc(p.label)}${p.ready ? '（就绪）' : '（缺配置）'}">${esc(p.icon)} ${esc(p.mention)}</button>`
              )
              .join('')}
            <label class="voice-check" style="margin-left:auto" title="派给 @antigravity 时新开后台独立线程去干活，绝不往你正在学习的对话框里插话">
              <input type="checkbox" id="dispatchBgChk" ${state.dispatchBgThread ? 'checked' : ''} />
              🧵 后台独立线程（不打断学习）
            </label>
          </div>
          <div class="composer-row">
            <textarea id="dispatchInput" class="composer-input" placeholder="直接输入任务，或以 @antigravity / @dsh / @qwen / @kimi / @glm / @zcode / @orca / @gemini 开头（Ctrl+Enter 发送）...">${esc(state.dispatchDraft)}</textarea>
            <button id="dispatchSendBtn" class="btn-primary" style="height:40px" ${state.dispatchSending ? 'disabled' : ''}>${state.dispatchSending ? '⏳ 派单中' : '🚀 派单 ↵'}</button>
          </div>
        </div>
      </div>

      <aside class="dispatch-side">
        <div class="side-panel">
          <div class="side-panel-head">
            <span>🎛️ 动态上下文胶囊</span>
            <span style="font-family:var(--mono);font-size:11px;color:${pctBudget > 85 ? 'var(--amber)' : 'var(--brand)'}">${room?.injectedTokens || 0} / ${room?.tokenLimit || 1200} tok</span>
          </div>
          <div class="qc-bar"><i style="width:${Math.max(4, pctBudget)}%"></i></div>
          <div class="capsule-list">
            ${caps
              .map((c) => {
                const on = activeCaps.includes(c.id);
                return `<button class="capsule-pill ${on ? 'on' : ''}" data-cap-id="${esc(c.id)}" title="点击切换是否注入「${esc(c.label)}」">${on ? '✓' : '○'} ${esc(c.label)} (${c.tokens}t)</button>`;
              })
              .join('')}
          </div>
          <div style="font-size:10.5px;color:var(--tx-1)">每次派单冷启动，只喂勾选胶囊，彻底杜绝 Context Rot。</div>
        </div>

        <div class="side-panel">
          <div class="side-panel-head">
            <span>🖼️ Live Artifact 交付预览</span>
            ${
              currentDel
                ? `<div style="display:flex;gap:4px">
                     <button class="btn-sm art-mode-btn" data-mode="visual" style="${state.artifactViewMode === 'visual' ? 'border-color:var(--brand);color:var(--brand)' : ''}">视图</button>
                     <button class="btn-sm art-mode-btn" data-mode="code" style="${state.artifactViewMode === 'code' ? 'border-color:var(--brand);color:var(--brand)' : ''}">源码</button>
                   </div>`
                : ''
            }
          </div>
          ${
            !currentDel
              ? `<div style="font-size:11.5px;color:var(--tx-1)">暂无 HTML 小制作。点上方「🎨 单页HTML小制作」让 <code>@dsh</code> 或 <code>@qwen</code> 生成后会自动出现在这里。</div>`
              : `
                ${
                  dels.length > 1
                    ? `<div class="capsule-list">${dels
                        .map(
                          (d) =>
                            `<button class="capsule-pill ${d.file === currentDel.file ? 'on' : ''} select-del-btn" data-file="${esc(d.file)}">${esc(d.file)}</button>`
                        )
                        .join('')}</div>`
                    : `<div style="font-size:11px;color:var(--tx-1)">📄 <code>${esc(currentDel.file)}</code> (${(currentDel.sizeBytes / 1024).toFixed(1)} KB)</div>`
                }
                <div class="art-preview-box ${state.artifactViewMode === 'visual' && currentDel.isHtml ? 'visual' : ''}">
                  ${
                    state.artifactViewMode === 'visual' && currentDel.isHtml
                      ? sanitizeHtmlForStaticPreview(currentDel.content)
                      : `<pre class="art-code">${esc(currentDel.content.slice(0, 8000))}</pre>`
                  }
                </div>
                <div style="display:flex;gap:5px;flex-wrap:wrap">
                  <button id="openArtBrowserBtn" class="btn-primary" data-file="${esc(currentDel.file)}" style="font-size:11px;padding:4px 8px">🌐 浏览器交互预览</button>
                  <button id="saveArtAppsBtn" class="btn-sm" data-file="${esc(currentDel.file)}">💾 存进 apps/</button>
                  <button id="copyArtCodeBtn" class="btn-sm">📋 复制源码</button>
                </div>`
          }
        </div>

        <div class="side-panel">
          <div class="side-panel-head">
            <span>📌 滚动共识 (SUMMARY.md)</span>
            <span style="font-size:10.5px;color:var(--tx-1)">花费 ¥${Number(room?.totalCostCny || 0).toFixed(3)}</span>
          </div>
          <div class="md-body" style="font-size:11.5px">${renderMarkdown(room?.summaryMd || '')}</div>
          <div style="font-size:10.5px;color:var(--tx-2);word-break:break-all">
            📁 总线：<code>${esc(room?.roomDir || '')}</code><br>
            📥 Gemini/豆包投放口：<code>inbox/</code> (${(room?.inbox || []).length} 文件)
          </div>
        </div>
      </aside>
    </div>`;
}

function renderHubView() {
  const hub = state.hub;
  const s = hub?.summary;
  const hosts = hub?.hosts || [];
  const skills = hub?.skills || [];
  const kb = hub?.kb;
  const mcps = hub?.mcps || [];

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="orca-head">
          <div>
            <h2>🧩 技能 / 知识库 / MCP 单源共享中心</h2>
            <div style="font-size:11.5px;color:var(--tx-1)">单一真相源：<code>STUDY_SHARED_HUB_URL</code> 指向的本地共享模块 · 同步动作由该模块执行</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button id="auditHubBtn" class="btn-secondary">${state.hubLoading ? '⏳ 体检中...' : '🛡️ 重新安全体检'}</button>
            <button id="syncHubBtn" class="btn-primary">${state.hubLoading ? '⏳ 同步中...' : '🔄 一键全平台同步'}</button>
          </div>
        </div>

        ${
          state.hubError
            ? `<div class="card" style="border-color:rgba(239,68,68,0.5);color:var(--danger)">⚠️ ${esc(state.hubError)}</div>`
            : !hub
            ? `<div class="card" style="color:var(--tx-1)">${state.hubLoading ? '⏳ 正在扫描五端技能目录、知识库与 MCP 清册...' : '点击右上角按钮扫描共享中心。'}</div>`
            : `
              <div class="orca-kpi-grid">
                <div class="orca-kpi">
                  <div class="orca-kpi-label">技能池（共享 / 总计）</div>
                  <div class="orca-kpi-val ok">${s.sharedSkills} / ${s.totalSkills}</div>
                </div>
                <div class="orca-kpi">
                  <div class="orca-kpi-label">五端挂载（就位 / 缺失）</div>
                  <div class="orca-kpi-val ${s.missingLinks > 0 ? 'warn' : 'ok'}">${s.syncedLinks} / ${s.missingLinks}</div>
                </div>
                <div class="orca-kpi">
                  <div class="orca-kpi-label">安全与冲突体检</div>
                  <div class="orca-kpi-val ${s.highSecurityIssues + s.conflicts > 0 ? 'danger' : 'ok'}">${s.highSecurityIssues} 危 / ${s.conflicts} 冲</div>
                </div>
                <div class="orca-kpi">
                  <div class="orca-kpi-label">共享知识库 (kb/)</div>
                  <div class="orca-kpi-val">${kb?.docCount || 0} 篇</div>
                </div>
              </div>

              <h3 style="margin:0 0 8px;font-size:13.5px">🗂️ 跨宿主技能同步矩阵（SkillHub + skillshare 模式）</h3>
              <div class="hub-table-wrap">
                <table class="hub-table">
                  <thead>
                    <tr>
                      <th>技能名称</th>
                      <th>安全检</th>
                      ${hosts.map((h) => `<th>${esc(h.label)}</th>`).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${skills
                      .map((sk) => {
                        const secOk = sk.issues.length === 0;
                        const secTitle = secOk ? '通过：无明文密钥/高危命令' : sk.issues.map((i) => i.label).join('；');
                        return `
                          <tr>
                            <td>
                              <div class="hub-skill-name">${esc(sk.name)} <span style="font-size:10px;color:var(--tx-2);font-weight:500">${(sk.sizeBytes / 1024).toFixed(1)}KB</span></div>
                              <div class="hub-skill-sub" title="${esc(sk.description || sk.sourcePath)}">${esc(sk.description || sk.sourceRootLabel)}</div>
                            </td>
                            <td><span class="hub-cell ${secOk ? 'linked' : 'missing'}" title="${esc(secTitle)}">${secOk ? '🛡️ 通过' : `⚠️ ${sk.issues.length} 项`}</span></td>
                            ${hosts
                              .map((h) => {
                                const cell = sk.hosts[h.id] || { status: 'missing', label: '未挂载' };
                                return `<td><span class="hub-cell ${esc(cell.status)}">${esc(cell.label)}</span></td>`;
                              })
                              .join('')}
                          </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>

              <h3 style="margin:0 0 8px;font-size:13.5px">📚 共享知识库底座（只读查背景 · 结论回原料箱）</h3>
              <div class="card" style="margin-bottom:14px">
                <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:12px">
                  <span class="hub-cell ${kb?.exists ? 'linked' : 'conflict'}">目录 ${esc(kb?.root || '')}</span>
                  <span class="hub-cell linked">已索引 ${kb?.docCount || 0} 篇</span>
                  <span class="hub-cell linked">原料箱 ${kb?.rawInboxCount || 0} 件</span>
                  <span class="hub-cell ${kb?.profileExists ? 'linked' : 'missing'}">${kb?.profileExists ? '✓ 个人画像就绪' : '缺个人画像'}</span>
                  <span class="hub-cell ${kb?.habitsExists ? 'linked' : 'missing'}">${kb?.habitsExists ? '✓ 红线 habits.json' : '缺红线配置'}</span>
                  <span class="hub-cell ${kb?.workingMemoryReady ? 'linked' : 'missing'}">${kb?.workingMemoryReady ? '✓ 工作记忆脚本' : '缺脚本'}</span>
                </div>
              </div>

              <h3 style="margin:0 0 8px;font-size:13.5px">🔌 MCP 与插件互通清册（区分标准共享与宿主代跑）</h3>
              <div class="mcp-card-grid">
                ${mcps
                  .map(
                    (m) => `
                      <div class="mcp-card">
                        <div class="qc-top">
                          <span class="qc-title" style="font-size:12.5px">${esc(m.name)}</span>
                          <span class="mcp-tier ${esc(m.tier)}">${m.tier === 'shared' ? '🟢 全平台共享' : '🟡 宿主代跑'}</span>
                        </div>
                        <div style="font-size:11px;color:var(--tx-1)">${esc(m.note)}</div>
                        <div style="font-size:10.5px;color:var(--tx-2)">覆盖：${esc((m.hosts || []).join(' · '))}</div>
                      </div>`
                  )
                  .join('')}
              </div>`
        }
      </div>
    </div>`;
}

function renderCouncilRunResult(result) {
  if (!result) return '';
  const reviews = (result.reviews || [])
    .map(
      (review) => `<div class="ai-review-card ${review.ok ? 'ok' : 'failed'}">
        <div class="ai-review-head">
          <strong>${esc(review.label || review.routeId)}</strong>
          <span class="tag-xs tag-prop">${esc(review.model || review.routeId)}</span>
          <span class="tag-xs ${review.ok ? 'tag-mastered' : 'tag-weak'}">${review.ok ? '✅ 已完成' : '❌ 失败'}</span>
        </div>
        <div class="ai-review-angle">${esc(review.angle || '')}</div>
        ${
          review.ok
            ? `<pre class="wolf-result-pre">${esc(review.text || '')}</pre>`
            : `<div class="capability-gate">${esc(review.error?.code || 'ERROR')}：${esc(review.error?.message || '该模型评审失败')}</div>`
        }
      </div>`
    )
    .join('');
  const summary = result.summary
    ? `<div class="ai-review-card ok">
         <div class="ai-review-head"><strong>汇总者</strong><span class="tag-xs tag-prop">${esc(result.summary.model || '')}</span><span class="tag-xs tag-mastered">✅ 已汇总</span></div>
         <pre class="wolf-result-pre">${esc(result.summary.text || '')}</pre>
       </div>`
    : `<div class="ai-review-card failed">
         <div class="ai-review-head"><strong>汇总者</strong><span class="tag-xs tag-weak">❌ 未汇总</span></div>
         <div class="capability-gate">${esc(result.summaryError?.code || 'NO_SUMMARY')}：${esc(result.summaryError?.message || '汇总未完成')}</div>
       </div>`;
  return `<div class="ai-council-result">
    <div class="ai-council-head">
      <span class="tag-xs ${result.status === 'complete' ? 'tag-mastered' : result.status === 'partial' ? 'tag-due' : 'tag-weak'}">${
        result.status === 'complete' ? '✅ 完整会诊' : result.status === 'partial' ? '⚠️ 部分失败（未重试换路由）' : '❌ 全部失败'
      }</span>
      <span class="tag-xs tag-prop">预算 2 评审 + 1 汇总 · 实际请求 ${result.budget?.totalRequests || 0} 次</span>
      ${result.evidenceTruncated ? '<span class="tag-xs tag-weak">证据已截断</span>' : ''}
    </div>
    <div class="ai-review-grid">${reviews}${summary}</div>
  </div>`;
}

function renderCouncilRunCard() {
  const { a, b, summary, routes } = councilRouteDefaults();
  const run = state.councilRun;
  const result = run?.result;
  const routeOptions = (selected) =>
    routes
      .map(
        (route) =>
          `<option value="${esc(route.id)}" ${route.id === selected ? 'selected' : ''}>${esc(route.icon || '🛣️')} ${esc(route.label)}${route.model ? ` · ${esc(route.model)}` : ''}</option>`
      )
      .join('');
  return `<div class="card ai-run-card">
    <h3>🧪 真实多模型会诊 <span class="tag-xs tag-prop">2 评审 + 1 汇总</span></h3>
    <p style="font-size:12px;color:var(--tx-1);margin:0 0 8px">
      显式选两个不同的已配置模型做独立评审，再选一个汇总者。页面只传路由别名，端点和 Key 固定在服务端；
      单个模型失败会原样展示，不会自动重试或静默改用别的路由。
    </p>
    ${
      routes.length < 2
        ? `<div class="capability-gate">至少需要两个已配置的非宿主模型路由才能真实会诊；仍可使用下方「召集四狼」准备宿主任务包。</div>`
        : `<div class="model-select-grid">
             <label>评审 A<select id="councilReviewA" class="select-sm">${routeOptions(a)}</select></label>
             <label>评审 B<select id="councilReviewB" class="select-sm">${routeOptions(b)}</select></label>
             <label>汇总者<select id="councilSummaryRoute" class="select-sm">${routeOptions(summary)}</select></label>
           </div>`
    }
    <div class="voice-dock-row" style="margin-top:8px">
      <button id="councilRunBtn" class="btn-primary" ${state.councilRunLoading || routes.length < 2 ? 'disabled' : ''}>${
        state.councilRunLoading ? '⏳ 正在召集真实模型...' : '🚀 真实会诊（2 评审 + 1 汇总）'
      }</button>
      ${run?.status === 'running' ? '<button id="councilRunCancelBtn" class="btn-sm">⏹ 取消会诊</button>' : ''}
      <span class="tag-xs ${run?.status === 'completed' ? 'tag-mastered' : run?.status === 'running' ? 'tag-due' : 'tag-prop'}">${runStatusLabel(run?.status)}</span>
    </div>
    ${state.councilRunError ? `<div class="capability-gate" style="margin-top:8px">⚠️ ${esc(state.councilRunError)}</div>` : ''}
    ${result ? renderCouncilRunResult(result) : ''}
  </div>`;
}

function renderCouncilView() {
  if (!capabilityEnabled('council')) {
    return `<div class="stage-scroll"><div class="container-md"><div class="card capability-gate">
      <h3>🔒 四狼教子会诊已关闭</h3>
      <p>${esc(capabilityReason('council') || 'STUDY_ENABLE_COUNCIL=0')}</p>
      <p>核心回合交接与显式模型路由仍然可用；移除该变量并重启即可恢复四狼会诊。</p>
    </div></div></div>`;
  }
  const council = state.council;
  const routing = state.catalog?.modelRouting;
  const route = currentModelRoute();
  const roleCards = council
    ? council.roles
        .map((role) => {
          const turn =
            (council.turns || []).find((item) => item.id === role.turnId) ||
            (council.turns || []).find((item) => item.roleId === role.roleId);
          const submitted = turn?.status === 'submitted';
          const result = turn?.result || {};
          const submitting = state.councilSubmitting === role.roleId;
          return `<div class="card wolf-card ${submitted ? 'wolf-done' : ''}">
            <div class="wolf-head">
              <h3>${role.icon} ${esc(role.name)} <span class="tag-xs tag-prop">${esc(role.focus)}</span></h3>
              <span class="tag-xs ${submitted ? 'tag-mastered' : 'tag-due'}">${
                submitted ? `${esc(result.outcome || '已交卷')}${result.score != null ? ` · ${result.score}/10` : ''}` : '待交卷'
              }</span>
            </div>
            <div class="wolf-meta">路由：${esc(role.routeLabel)}${role.model ? ` · ${esc(role.model)}` : ''} · 回合 <code>${esc(role.turnId)}</code></div>
            <details class="wolf-prompt">
              <summary>查看出诊单 / 提示词</summary>
              <pre class="wolf-prompt-pre">${esc(turn?.prompt || '回合包尚未加载，点右上角刷新会诊状态')}</pre>
              <button class="btn-sm copy-wolf-prompt-btn" data-turn-id="${esc(role.turnId)}">📋 复制出诊单</button>
            </details>
            ${
              submitted
                ? `<div class="wolf-review">
                     ${result.verdict ? `<div><strong>结论：</strong>${esc(result.verdict)}</div>` : ''}
                     ${result.strengths?.length ? `<div><strong>亮点：</strong>${esc(result.strengths.join('；'))}</div>` : ''}
                     ${result.gaps?.length ? `<div><strong>待补：</strong>${esc(result.gaps.join('；'))}</div>` : ''}
                     ${result.nextStep ? `<div><strong>下一步：</strong>${esc(result.nextStep)}</div>` : ''}
                     ${result.text ? `<pre class="wolf-result-pre">${esc(result.text)}</pre>` : ''}
                   </div>`
                : `<div class="note-form">
                     <textarea id="wolfReview-${esc(role.roleId)}" class="textarea-field" placeholder="粘贴该模型对本回合的回复；也支持直接粘贴 JSON：{&quot;verdict&quot;,&quot;strengths&quot;,&quot;gaps&quot;,&quot;nextStep&quot;,&quot;score&quot;}"></textarea>
                     <div class="wolf-submit-row">
                       <label class="voice-check">评分 <input id="wolfScore-${esc(role.roleId)}" class="select-sm" type="number" min="0" max="10" step="0.5" placeholder="0–10" style="width:74px" /></label>
                       <button class="btn-primary submit-wolf-btn" data-role-id="${esc(role.roleId)}" data-turn-id="${esc(role.turnId)}" ${submitting ? 'disabled' : ''}>${submitting ? '⏳ 提交中' : '✅ 提交这一狼'}</button>
                     </div>
                   </div>`
            }
          </div>`;
        })
        .join('')
    : '';

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="card council-intro">
          <h3>🐺 四狼教子 · 多模型会诊</h3>
          <p style="font-size:12.5px;color:var(--tx-1);margin:0 0 10px">
            同一份作答，四只狼独立审阅：<strong>断因狼</strong>查因果与前提、<strong>反例狼</strong>找边界反例、
            <strong>落地狼</strong>给步骤成本、<strong>验收狼</strong>给评分与下一题。四狼交齐后本地自动合议，不发起任何模型网络请求。
          </p>
          <div class="council-route-line">
            <span>顶栏显式路由：<strong>${esc(route?.icon || '🏠')} ${esc(route?.label || routing?.selectedRouteId || '宿主模型')}</strong>${route?.model ? ` · ${esc(route.model)}` : ''}</span>
            <span class="tag-xs tag-prop">${routing?.routes?.filter((item) => item.available).length || 1} 条可用路线</span>
          </div>
          <div class="note-form">
            <input id="councilQuestion" class="input-field" placeholder="要会诊的问题，例如：为什么缓存能提速？" value="${esc(state.councilQuestion)}" />
            <textarea id="councilAnswer" class="textarea-field" placeholder="先写下你的作答，四狼才有东西可审...">${esc(state.councilAnswer)}</textarea>
            <div class="voice-dock-row">
              <button id="councilPrepareBtn" class="btn-primary" ${state.councilLoading ? 'disabled' : ''}>${state.councilLoading ? '⏳ 正在准备四狼回合...' : '🐺 召集四狼'}</button>
              <button id="councilHostBtn" class="btn-secondary" ${!state.councilQuestion.trim() ? 'disabled' : ''}>📨 让宿主导师完成会诊</button>
              <button id="councilCopyTaskBtn" class="btn-secondary" ${!council ? 'disabled' : ''}>📋 复制带 turnId 的会诊任务</button>
              <button id="councilRefreshBtn" class="btn-secondary" ${state.councilLoading ? 'disabled' : ''}>🔄 刷新状态</button>
              <button id="councilClearBtn" class="btn-sm" title="只清空界面草稿，不删除已持久化的会诊">清空草稿</button>
            </div>
          </div>
          ${state.councilError ? `<div class="capability-gate" style="margin-top:8px">⚠️ ${esc(state.councilError)}</div>` : ''}
        </div>

        ${renderCouncilRunCard()}

        ${
          council
            ? `<div class="card council-session-head">
                 <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                   <h3 style="margin:0">📜 会诊 ${esc(council.id)}</h3>
                   <span class="tag-xs ${council.status === 'complete' ? 'tag-mastered' : 'tag-due'}">${council.status === 'complete' ? '已合议' : '审阅中'}</span>
                   <span class="tag-xs tag-prop">${(council.roles || []).filter((role) => role.status === 'completed' || role.status === 'failed').length}/4 已交卷</span>
                 </div>
                 <div style="font-size:12px;color:var(--tx-1);margin-top:6px">问题：${esc(council.question)}</div>
                 <div style="font-size:12px;color:var(--tx-1)">作答：${esc(council.answer || '—')}</div>
               </div>
               <div class="wolf-grid">${roleCards}</div>
               ${
                 council.synthesis
                   ? `<div class="card synthesis-card">
                        <h3>🧭 本地合议结论</h3>
                        <div class="synthesis-verdict">${esc(council.synthesis.verdict)}</div>
                        <div class="synthesis-grid">
                          <div>均分：<strong>${council.synthesis.avgScore ?? '—'}</strong> / 10</div>
                          <div>交卷：<strong>${council.synthesis.reviewed}/${council.synthesis.total}</strong></div>
                          <div>共识：${esc((council.synthesis.consensus || []).join('；') || '暂无')}</div>
                          <div>待补：${esc((council.synthesis.gaps || []).join('；') || '暂无')}</div>
                          <div>分歧：${esc((council.synthesis.disagreements || []).join('；') || '无')}</div>
                          <div>下一步：${esc(council.synthesis.nextStep || '—')}</div>
                        </div>
                      </div>`
                   : `<div class="card empty-state">四狼交齐后自动合议。可把每只狼的出诊单复制给对应模型，再把回复贴回上方。</div>`
               }`
            : `<div class="card empty-state">
                 <p>还没有会诊。填好问题与作答后点「召集四狼」，工作台会持久化四个独立回合包，不会自动拨号或调用外部模型。</p>
               </div>`
        }
      </div>
    </div>`;
}

function renderInterviewHistory() {
  const items = state.interviewHistory || [];
  if (!items.length) {
    return `<div class="empty-state" style="padding:12px">还没有本地面试记录。完成一轮电话面试后会保存在本机浏览器。</div>`;
  }
  return items
    .map(
      (item) => `<div class="interview-history-item">
        <div><strong>${esc(item.track === 'fde' ? 'FDE / 应用开发' : 'AI 售前 / 实施')}</strong>
          <span class="tag-xs tag-prop">${item.durationSec || 0}s</span>
          <span style="font-size:11px;color:var(--tx-1);float:right">${esc(item.at || '')}</span>
        </div>
        <div style="font-size:11.5px;color:var(--tx-1);margin-top:4px">${esc((item.summary || item.transcriptText || '无转写').slice(0, 240))}</div>
      </div>`
    )
    .join('');
}

function renderInterviewTextCard() {
  const route = currentModelRoute();
  const isHost = !route || route.kind === 'host' || route.id === 'host';
  const run = state.interviewTextRun;
  const answer = run?.result?.answer || '';
  const turnId = state.interviewTextTurnId || run?.turnId || run?.result?.turn?.id || '';
  return `<div class="card ai-run-card">
    <h3>✍️ 文字面试作答 <span class="tag-xs tag-prop">真实服务端调用</span></h3>
    <p style="font-size:12px;color:var(--tx-1);margin:0 0 8px">
      当前路由：<strong>${esc(route?.icon || '🏠')} ${esc(route?.label || '宿主模型')}</strong>${route?.model ? ` · ${esc(route.model)}` : ''}。
      页面只传路由别名；${isHost ? '宿主模式会生成带 turnId 的可复制任务，可在任意浏览器人工回填。' : '提交后真实调用所选模型，运行中可取消，失败不会静默换路由。'}
    </p>
    <div class="ai-field-grid">
      <label>练习线
        <select id="interviewTextTrackSelect" class="select-sm">
          <option value="delivery" ${state.interviewTextTrack === 'delivery' ? 'selected' : ''}>AI 售前 / 实施</option>
          <option value="fde" ${state.interviewTextTrack === 'fde' ? 'selected' : ''}>FDE / 应用开发</option>
        </select>
      </label>
      <span class="tag-xs tag-prop">${runStatusLabel(run?.status)}</span>
    </div>
    <input id="interviewTextQuestion" class="input-field" placeholder="面试题，例如：客户临时改需求，你怎么处理？" value="${esc(state.interviewTextQuestion)}" />
    <textarea id="interviewTextAnswer" class="textarea-field" placeholder="写下你的文字作答..." style="margin-top:6px">${esc(state.interviewTextAnswer)}</textarea>
    <div class="voice-dock-row" style="margin-top:6px">
      <button id="interviewTextStartBtn" class="btn-primary" ${state.interviewTextLoading ? 'disabled' : ''}>${
        state.interviewTextLoading ? '⏳ 处理中...' : isHost ? '📋 生成面试宿主任务' : '🚀 真实发送文本面试'
      }</button>
      ${run?.status === 'running' ? '<button id="interviewTextCancelBtn" class="btn-sm">⏹ 取消本次提交</button>' : ''}
    </div>
    ${state.interviewTextError ? `<div class="capability-gate" style="margin-top:8px">⚠️ ${esc(state.interviewTextError)}</div>` : ''}
    ${
      state.interviewTextHostTask
        ? `<div class="ai-host-task">
             <div class="ai-host-task-head"><strong>面试宿主任务</strong><span class="tag-xs tag-prop">turnId：${esc(turnId)}</span></div>
             <pre class="wolf-prompt-pre" id="interviewTextHostPre">${esc(state.interviewTextHostTask)}</pre>
             <div class="voice-dock-row">
               <button id="interviewTextCopyTaskBtn" class="btn-sm">📋 复制带 turnId 的任务</button>
               <span class="tag-xs tag-prop">revision=${esc(state.interviewTextTurnRevision ?? 0)}</span>
             </div>
             <textarea id="interviewTextManual" class="textarea-field" placeholder="把宿主的回答粘贴到这里..." >${esc(state.interviewTextManual)}</textarea>
             <div class="voice-dock-row"><button id="interviewTextManualSubmitBtn" class="btn-secondary">✅ 人工回填面试反馈</button></div>
           </div>`
        : ''
    }
    ${
      answer
        ? `<div class="ai-result"><div class="synthesis-verdict">模型面试反馈</div><pre class="wolf-result-pre">${esc(answer)}</pre>
             ${turnId ? `<div class="tag-xs tag-prop">已持久化回合 ${esc(turnId)}</div>` : ''}</div>`
        : ''
    }
  </div>`;
}

function renderInterviewView() {
  const caps = state.catalog?.capabilities || {};
  const interviewGate = caps.interview || { enabled: false, reason: '未配置' };
  const voiceGate = caps.voice || { enabled: false, reason: '未配置' };
  const lesson = state.focusDetail?.lesson;
  const callControls = state.callActive
    ? `<button id="callHangupBtn" class="voice-rec-btn recording" ${state.callBusy ? 'disabled' : ''}>📵 挂断并交导师复盘 · <span id="callTimerLabel">${formatVoiceClock(state.callElapsedSec)}</span></button>
       <button id="callMuteBtn" class="btn-sm">${state.callMuted ? '🎙️ 取消静音' : '🔇 麦静音'}</button>
       <span id="callPhaseLabel" class="voice-stream-badge" style="border-color:rgba(16,185,129,0.4);color:#6ee7b7">${callPhaseLabel(state.callPhase)}</span>`
    : `<button id="callDialBtn" class="voice-rec-btn" style="border-color:rgba(16,185,129,0.65);color:#6ee7b7" ${state.callBusy || !interviewGate.enabled ? 'disabled' : ''}>${state.callBusy ? '⏳ 正在接通...' : interviewGate.enabled ? '📞 拨号开面（全双工免按键）' : '🔒 电话面试未启用'}</button>
       <button class="btn-sm" id="callHangupPreview" disabled>📵 挂断</button>
       <select id="callTrackSelect" class="btn-sm" style="background:rgba(15,23,42,0.8);color:#e2e8f0;border:1px solid rgba(148,163,184,0.3)">
         <option value="delivery" ${state.callTrack === 'delivery' ? 'selected' : ''}>下沉切入线：AI售前/实施</option>
         <option value="fde" ${state.callTrack === 'fde' ? 'selected' : ''}>向上爬坡线：FDE/应用开发</option>
       </select>
       <span id="callPhaseLabel" class="voice-stream-badge" style="border-color:rgba(16,185,129,0.4);color:#6ee7b7">${callPhaseLabel(state.callPhase)}</span>`;

  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="card interview-hero">
          <h3>🎤 综合面试</h3>
          <p style="font-size:12.5px;color:var(--tx-1);margin:0">
            一条线练习完整表达，另一条线随时按键说话。电话面试是可选能力：未配置时按钮只读，不会真实拨号；
            按键说话使用浏览器听写 + 本机 <code>speechSynthesis</code> 播报，取消按钮会立即中止。
          </p>
          <div class="capability-row">
            <span class="tag-xs ${interviewGate.enabled ? 'tag-mastered' : 'tag-weak'}">电话面试：${interviewGate.enabled ? '已启用' : '未启用'}</span>
            <span class="tag-xs ${voiceGate.enabled ? 'tag-mastered' : 'tag-weak'}">服务端语音：${voiceGate.enabled ? '已启用' : '未启用'}</span>
            <span class="tag-xs tag-prop">本地播报：${'speechSynthesis' in window ? '可用' : '不可用'}</span>
          </div>
          ${!interviewGate.enabled ? `<div class="capability-gate">🔒 ${esc(interviewGate.reason || '电话面试未启用')}</div>` : ''}
        </div>

        ${renderInterviewTextCard()}

        <div class="card interview-phone-card">
          <h3>📞 全双工电话面试（可选）</h3>
          <div class="voice-dock-row">${callControls}</div>
          ${
            state.callActive || (state.callTurns || []).length
              ? `<div class="voice-live-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:8px">
                   ${state.callActive ? `<div class="voice-level-bar" title="耳机麦克风实时收音量"><i id="callLevelFill" style="width:${Math.max(4, state.callMicLevel)}%"></i></div>` : ''}
                   <div id="callLogBox" style="max-height:190px;overflow-y:auto;padding:6px 8px;border-radius:8px;background:rgba(15,23,42,0.55)">${renderCallLogHtml()}</div>
                 </div>`
              : ''
          }
          ${state.callError ? `<div class="voice-err-row"><span class="voice-err-text">⚠️ ${esc(state.callError)}</span></div>` : ''}
          <div style="font-size:11.5px;color:var(--tx-1);margin-top:8px">挂断后会把实录交给当前导师复盘；本页不会自动开始通话。</div>
        </div>

        <div class="card interview-ptt-card">
          <h3>🎙️ 按键说话 · 本地播报</h3>
          <p style="font-size:12px;color:var(--tx-1);margin:0 0 8px">
            按住按钮或空格说话，松开停止；听写文字可编辑后发给导师。播报只走本机扬声器，点击「取消播报」立即停止。
          </p>
          <div class="voice-dock-row">
            <button id="pttHoldBtn" class="voice-rec-btn ${state.pttListening ? 'recording' : ''}" title="按住说话，松开停止">${state.pttListening ? '🔴 正在听...' : '🎙️ 按住说话'}</button>
            <span id="pttStatusLabel" class="voice-stream-badge">${
              state.pttListening
                ? '🔴 正在听你说话，松开即停'
                : state.pttSupported
                ? '🎙️ 按住说话（或按住空格）'
                : '⌨️ 当前浏览器不支持本地听写，可直接输入文字'
            }</span>
            <button id="pttCancelBtn" class="btn-sm" title="取消本次听写并清空转写">🚫 取消听写</button>
            <button id="localSpeakBtn" class="btn-sm" title="用本机扬声器播报当前转写">🔈 本地播报</button>
            <button id="localCancelSpeechBtn" class="btn-sm" ${state.speechPlaying ? '' : 'disabled'} title="立即取消本地播报">⏹ 取消播报</button>
          </div>
          <div id="pttErrorLabel" class="voice-err-row" style="color:var(--amber)">${esc(state.pttError || '')}</div>
          <textarea id="pttTranscriptInput" class="textarea-field" style="margin-top:8px;min-height:74px" placeholder="听写结果会出现在这里，也可以直接输入...">${esc(state.pttText)}</textarea>
          <div class="voice-dock-row" style="margin-top:6px">
            <button id="pttSendBtn" class="btn-primary">发给当前导师 ↵</button>
            <span id="speechStatusLabel" class="voice-stream-badge">${state.speechPlaying ? '🔊 本地扬声器播报中' : '🔈 本地播报待命'}</span>
          </div>
        </div>

        <div class="card">
          <h3>🧾 最近面试记录（本机）</h3>
          ${renderInterviewHistory()}
        </div>
      </div>
    </div>`;
}


function renderImportView() {
  const dshCard = capabilityEnabled('dshImport')
    ? `<div class="card"><h3>🔄 从 DSH \`lookatstudy\` 同步进度（只读安全）</h3>
          <p style="font-size:12.5px;color:var(--tx-1);margin:0 0 10px">
            自动合并你 DSH 里的课程、掌握度、笔记、黑板产物和 XP，绝不覆盖你在 Antigravity 新完成的进度，也绝不改动 DSH 原文件。
            ${state.catalog?.dshSyncedAt ? `<br>上次同步：${esc(state.catalog.dshSyncedAt)}` : ''}
          </p>
          <button id="syncDshCardBtn" class="btn-primary">🔄 立即从 DSH 同步</button>
        </div>`
    : `<div class="card capability-gate">
          <h3>🔒 DSH 进度导入（可选能力已关闭）</h3>
          <p>${esc(capabilityReason('dshImport') || '未启用')}。设置环境变量并重启工作台后，此卡片会出现。</p>
        </div>`;
  return `
    <div class="stage-scroll">
      <div class="container-md">
        <div class="card">
          <h3>思考与表达入门</h3><p>练习找反例、写验收条件和解释概念。</p><button data-starter class="btn-primary">载入示例课程</button>
        </div>
        ${dshCard}

        <div class="card">
          <h3>📁 导入本地 Markdown 文件夹</h3>
          <div class="note-form">
            <input id="impFolderTitle" class="input-field" placeholder="课程名称（留空则使用文件夹名）" />
            <input id="impFolderPath" class="input-field" placeholder="文件夹绝对路径，如 工作区\\.cache\\course-w1w10" />
            <div><button id="impFolderBtn" class="btn-primary">📂 扫描并生成课程</button></div>
          </div>
        </div>

        <div class="card">
          <h3>📝 粘贴 Markdown 生成课程</h3>
          <div class="note-form">
            <input id="impMdTitle" class="input-field" placeholder="课程标题（如：MCP 与工具调用速成）" />
            <textarea id="impMdContent" class="textarea-field" style="min-height:120px" placeholder="粘贴 Markdown 内容（用 # 分章，## 分课时）..."></textarea>
            <div><button id="impMdBtn" class="btn-primary">✨ 生成结构化课程</button></div>
          </div>
        </div>
      </div>
    </div>`;
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;
  document.documentElement.style.setProperty('--fs-scale', String(state.fontScale));

  if (state.loading && !state.catalog) {
    root.innerHTML = `<div class="empty-state">⏳ 正在加载学习工作台...</div>`;
    return;
  }

  let mainContent = '';
  const allowedViews = {
    learn: true,
    council: capabilityEnabled('council'),
    interview: true,
    ledger: true,
    review: true,
    import: true,
    dispatch: !standaloneMode && capabilityEnabled('dispatch'),
    orca: capabilityEnabled('telemetry'),
    hub: !standaloneMode && capabilityEnabled('hub'),
  };
  if (!allowedViews[state.mainView]) state.mainView = 'learn';

  if (state.mainView === 'learn') mainContent = renderLearnView();
  else if (state.mainView === 'council') mainContent = renderCouncilView();
  else if (state.mainView === 'interview') mainContent = renderInterviewView();
  else if (state.mainView === 'dispatch') mainContent = renderDispatchView();
  else if (state.mainView === 'ledger') mainContent = renderLedgerView();
  else if (state.mainView === 'review') mainContent = renderReviewView();
  else if (state.mainView === 'orca') mainContent = renderOrcaView();
  else if (state.mainView === 'hub') mainContent = renderHubView();
  else if (state.mainView === 'import') mainContent = renderImportView();

  const teleHostHtml =
    state.focusMode || !capabilityEnabled('telemetry')
      ? ''
      : `<div id="telemetryHost">${renderTelemetryStripInner()}</div>`;
  root.innerHTML = `${renderTopbar()}${teleHostHtml}${mainContent}<div id="toast" class="toast"></div>`;
  bindEvents();
}

function bindTelemetryEvents() {
  document.querySelectorAll('.open-orca-btn').forEach((btn) => {
    btn.onclick = () => {
      state.mainView = 'orca';
      state.drawerOpen = false;
      render();
    };
  });
  const refBtn = document.getElementById('refreshTeleBtn');
  if (refBtn) {
    refBtn.onclick = () => refreshTelemetry(true);
  }
  const togBtn = document.getElementById('toggleQuotaStripBtn');
  if (togBtn) {
    togBtn.onclick = () => {
      state.quotaStripOpen = !state.quotaStripOpen;
      render();
    };
  }
}

/* ---------------- Event Binding ---------------- */

function bindEvents() {
  bindTelemetryEvents();

  const forceOrcaBtn = document.getElementById('forceRefreshOrcaBtn');
  if (forceOrcaBtn) {
    forceOrcaBtn.onclick = () => {
      showToast('🔄 正在实测 Orca 状态与各家余额...');
      refreshTelemetry(true);
    };
  }

  document.querySelectorAll('.orca-filter-btn').forEach((btn) => {
    btn.onclick = () => {
      state.orcaFilter = btn.dataset.of;
      render();
    };
  });

  document.querySelectorAll('.copy-wt-path-btn').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.path || '');
        showToast('📋 已复制工作树路径');
      } catch (_) {
        showToast('复制失败');
      }
    };
  });

  document.querySelectorAll('.ask-wt-summary-btn').forEach((btn) => {
    btn.onclick = () => {
      const name = btn.dataset.wtName || '';
      const p = btn.dataset.wtPath || '';
      sendToMentor(
        `请调用 study_get_telemetry 或检查 Orca 工作树「${name}」（路径：${p}）的最新状态与改动，给我 3 行以内的进度总结和下一步建议。`,
        { forceTarget: 'current' }
      );
    };
  });

  document.querySelectorAll('.nav-pill[data-view]').forEach((btn) => {
    btn.onclick = () => {
      state.mainView = btn.dataset.view;
      state.drawerOpen = false;
      render();
      if (state.mainView === 'hub' && capabilityEnabled('hub') && !state.hub && !state.hubLoading) {
        loadHub('audit');
      }
      if (state.mainView === 'dispatch' && capabilityEnabled('dispatch') && !state.dispatch && !state.dispatchLoading) {
        callDispatch('state');
      }
      if (state.mainView === 'council' && capabilityEnabled('council')) {
        loadCouncil('state');
      }
      if (state.mainView === 'interview') {
        state.pttSupported = Boolean(getSpeechRecognitionCtor());
        updatePttDom();
      }
    };
  });

  // Dispatch Workbench bindings
  const dispatchRoomSelect = document.getElementById('dispatchRoomSelect');
  if (dispatchRoomSelect) {
    dispatchRoomSelect.onchange = () => callDispatch('state', { roomId: dispatchRoomSelect.value });
  }
  const toggleNewRoomBtn = document.getElementById('toggleNewRoomBtn');
  if (toggleNewRoomBtn) {
    toggleNewRoomBtn.onclick = () => {
      state.newRoomOpen = !state.newRoomOpen;
      render();
    };
  }
  const cancelNewRoomBtn = document.getElementById('cancelNewRoomBtn');
  if (cancelNewRoomBtn) {
    cancelNewRoomBtn.onclick = () => {
      state.newRoomOpen = false;
      render();
    };
  }
  const confirmNewRoomBtn = document.getElementById('confirmNewRoomBtn');
  if (confirmNewRoomBtn) {
    confirmNewRoomBtn.onclick = async () => {
      const title = document.getElementById('newRoomTitleInput')?.value?.trim();
      state.newRoomOpen = false;
      await callDispatch('create_room', { title: title || undefined });
      showToast('✅ 已创建新派单房间');
    };
  }
  document.querySelectorAll('.preset-pill').forEach((btn) => {
    btn.onclick = () => {
      const p = (state.dispatch?.presets || []).find((x) => x.id === btn.dataset.presetId);
      if (!p) return;
      state.dispatchTarget = p.defaultTarget || 'dsh';
      state.dispatchDraft = p.promptTemplate || '';
      render();
      const inp = document.getElementById('dispatchInput');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    };
  });
  document.querySelectorAll('.target-pill').forEach((btn) => {
    btn.onclick = () => {
      state.dispatchTarget = btn.dataset.target;
      render();
    };
  });
  const dispatchBgChk = document.getElementById('dispatchBgChk');
  if (dispatchBgChk) {
    dispatchBgChk.onchange = () => {
      state.dispatchBgThread = dispatchBgChk.checked;
    };
  }
  const dispatchInput = document.getElementById('dispatchInput');
  if (dispatchInput) {
    dispatchInput.oninput = (e) => {
      state.dispatchDraft = e.target.value;
    };
    dispatchInput.onkeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('dispatchSendBtn')?.click();
      }
    };
  }
  const dispatchSendBtn = document.getElementById('dispatchSendBtn');
  if (dispatchSendBtn) {
    dispatchSendBtn.onclick = async () => {
      const raw = (document.getElementById('dispatchInput')?.value || state.dispatchDraft || '').trim();
      if (!raw) return showToast('请先输入派单任务内容');
      state.dispatchDraft = '';
      const sc = await callDispatch('send', {
        roomId: state.dispatch?.activeRoomId,
        target: state.dispatchTarget,
        prompt: raw,
      });
      if (sc?.dispatchResult?.chiefMessage) {
        await sendToMentor(sc.dispatchResult.chiefMessage, {
          forceTarget: state.dispatchBgThread ? 'new' : 'current',
          bgLabel: true,
        });
      } else if (sc?.dispatchResult?.copyPrompt) {
        try {
          await navigator.clipboard.writeText(sc.dispatchResult.copyPrompt);
          showToast('📋 已复制精简提词包到剪贴板，去粘贴给 Gemini / 豆包即可');
        } catch (_) {}
      } else if (sc?.dispatchResult) {
        const r = sc.dispatchResult;
        showToast(
          `✅ @${r.target} 完成（${r.seconds || 0}s · ${r.tokens || 0} tok）${r.deliverable ? ' · 已提取 HTML 预览' : ''}`
        );
      }
    };
  }
  const redTeamBtn = document.getElementById('redTeamBtn');
  if (redTeamBtn) {
    redTeamBtn.onclick = async () => {
      showToast('🔍 正在召唤异构模型独立红队挑刺 1 轮...');
      const sc = await callDispatch('redteam', { roomId: state.dispatch?.activeRoomId });
      if (sc?.dispatchResult) {
        showToast(`🛡️ 异构红队 (@${sc.dispatchResult.target}) 挑刺完成`);
      }
    };
  }
  const chiefReviewBtn = document.getElementById('chiefReviewBtn');
  if (chiefReviewBtn) {
    chiefReviewBtn.onclick = () => {
      const r = state.dispatch?.activeRoom;
      if (!r) return;
      const last = (r.turns || [])[r.turns.length - 1];
      sendToMentor(
        `[总包验收] 请阅读文件总线房间「${r.title}」的共识文件 ${r.roomDir}\\SUMMARY.md${
          last?.path ? ` 与最新分包产出 ${last.path}` : ''
        }，帮我做终审把关、指出疏漏并给我最终可用版本。`,
        { forceTarget: state.dispatchBgThread ? 'new' : 'current', bgLabel: true }
      );
    };
  }
  const archiveKbBtn = document.getElementById('archiveKbBtn');
  if (archiveKbBtn) {
    archiveKbBtn.onclick = async () => {
      const sc = await callDispatch('archive_kb', { roomId: state.dispatch?.activeRoomId });
      if (sc?.archivedPath) showToast('📥 已归档到知识库原料箱');
    };
  }
  const exportOrcaBtn = document.getElementById('exportOrcaBtn');
  if (exportOrcaBtn) {
    exportOrcaBtn.onclick = async () => {
      const sc = await callDispatch('export_orca', { roomId: state.dispatch?.activeRoomId });
      if (sc?.exportedPath) showToast('🚀 已导出 ORCA_TASK.md');
    };
  }
  document.querySelectorAll('.capsule-pill[data-cap-id]').forEach((btn) => {
    btn.onclick = () =>
      callDispatch('toggle_capsule', {
        roomId: state.dispatch?.activeRoomId,
        capsuleId: btn.dataset.capId,
      });
  });
  document.querySelectorAll('.select-del-btn').forEach((btn) => {
    btn.onclick = () => {
      state.selectedArtifact = btn.dataset.file;
      render();
    };
  });
  document.querySelectorAll('.art-mode-btn').forEach((btn) => {
    btn.onclick = () => {
      state.artifactViewMode = btn.dataset.mode;
      render();
    };
  });
  const openArtBrowserBtn = document.getElementById('openArtBrowserBtn');
  if (openArtBrowserBtn) {
    openArtBrowserBtn.onclick = async () => {
      const sc = await callDispatch('open_browser', {
        roomId: state.dispatch?.activeRoomId,
        fileName: openArtBrowserBtn.dataset.file,
      });
      if (sc?.opened) showToast(`🌐 已在 ${sc.opened.openedWith} 打开完整交互预览`);
    };
  }
  const saveArtAppsBtn = document.getElementById('saveArtAppsBtn');
  if (saveArtAppsBtn) {
    saveArtAppsBtn.onclick = async () => {
      const sc = await callDispatch('save_app', {
        roomId: state.dispatch?.activeRoomId,
        fileName: saveArtAppsBtn.dataset.file,
      });
      if (sc?.savedApp) showToast(`💾 已存入 工作区/apps\\${sc.savedApp.appName}\\index.html`);
    };
  }
  const copyArtCodeBtn = document.getElementById('copyArtCodeBtn');
  if (copyArtCodeBtn) {
    copyArtCodeBtn.onclick = async () => {
      const dels = state.dispatch?.activeRoom?.deliverables || [];
      const cur = dels.find((d) => d.file === state.selectedArtifact) || dels[0];
      if (!cur) return;
      try {
        await navigator.clipboard.writeText(cur.content || '');
        showToast('📋 已复制 HTML 源码');
      } catch (_) {
        showToast('复制失败');
      }
    };
  }

  const auditHubBtn = document.getElementById('auditHubBtn');
  if (auditHubBtn) {
    auditHubBtn.onclick = () => loadHub('audit');
  }
  const syncHubBtn = document.getElementById('syncHubBtn');
  if (syncHubBtn) {
    syncHubBtn.onclick = () => loadHub('sync');
  }

  document.querySelectorAll('.subtab').forEach((btn) => {
    btn.onclick = () => {
      state.subTab = btn.dataset.subtab;
      render();
    };
  });

  const focusModeBtn = document.getElementById('focusModeBtn');
  if (focusModeBtn) {
    focusModeBtn.onclick = () => {
      state.focusMode = !state.focusMode;
      state.drawerOpen = false;
      showToast(state.focusMode ? '📖 已进入专注模式（100% 视野看讲义）' : '已退出专注模式');
      render();
    };
  }

  const drawerBtn = document.getElementById('drawerToggleBtn');
  if (drawerBtn) {
    drawerBtn.onclick = () => {
      if (window.innerWidth <= 960) {
        state.drawerOpen = !state.drawerOpen;
      } else {
        if (state.focusMode) {
          state.focusMode = false;
          state.railCollapsed = false;
        } else {
          state.railCollapsed = !state.railCollapsed;
        }
      }
      render();
    };
  }

  const closeRailBtn = document.getElementById('closeRailBtn');
  if (closeRailBtn) {
    closeRailBtn.onclick = () => {
      state.drawerOpen = false;
      state.railCollapsed = true;
      render();
    };
  }

  const modelRouteSelect = document.getElementById('modelRouteSelect');
  if (modelRouteSelect) {
    modelRouteSelect.onchange = async () => {
      const routeId = modelRouteSelect.value;
      state.modelRouteSaving = true;
      try {
        const res = await callTool('study_app_set_model_route', { routeId });
        if (res?.modelRouting && state.catalog) state.catalog.modelRouting = res.modelRouting;
        const route = res?.modelRouting?.selectedRoute;
        showToast(`🛣️ 显式路由已切换为 ${route?.label || routeId}`);
      } finally {
        state.modelRouteSaving = false;
        render();
      }
    };
  }

  const modeSelect = document.getElementById('modeSelect');
  if (modeSelect) {
    modeSelect.onchange = async () => {
      await callTool('study_set_mode', { mode: modeSelect.value });
      if (state.catalog) state.catalog.mode = modeSelect.value;
      showToast('已切换教学风格');
    };
  }

  const threadModeSelect = document.getElementById('threadModeSelect');
  if (threadModeSelect) {
    threadModeSelect.onchange = async () => {
      await callTool('study_app_set_thread_mode', { threadMode: threadModeSelect.value });
      if (state.catalog) state.catalog.threadMode = threadModeSelect.value;
      showToast(
        threadModeSelect.value === 'per_lesson'
          ? '🧵 已切换：每课自动切出独立对话线程（防污染）'
          : '💬 已切换：消息直接发到当前对话'
      );
      render();
    };
  }

  const syncHandler = async () => {
    showToast('🔄 正在从 DSH 同步...');
    const res = await callTool('study_app_sync_dsh', {});
    if (res?.syncResult) showToast('✅ ' + res.syncResult.message);
    render();
  };
  const syncBtn = document.getElementById('syncDshBtn');
  if (syncBtn) syncBtn.onclick = syncHandler;
  const syncCardBtn = document.getElementById('syncDshCardBtn');
  if (syncCardBtn) syncCardBtn.onclick = syncHandler;

  const zoomOut = document.getElementById('zoomOutBtn');
  if (zoomOut) zoomOut.onclick = () => { state.fontScale = Math.max(0.85, Number((state.fontScale - 0.08).toFixed(2))); render(); };
  const zoomIn = document.getElementById('zoomInBtn');
  if (zoomIn) zoomIn.onclick = () => { state.fontScale = Math.min(1.3, Number((state.fontScale + 0.08).toFixed(2))); render(); };

  const courseSelect = document.getElementById('courseSelect');
  if (courseSelect) {
    courseSelect.onchange = async () => {
      await callTool('study_app_focus', { courseId: courseSelect.value });
      render();
    };
  }

  const railSearch = document.getElementById('railSearch');
  if (railSearch) {
    railSearch.oninput = (e) => {
      state.search = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById('railSearch');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    };
  }

  document.querySelectorAll('.sec-header').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.secKey;
      state.collapsedSections[k] = !state.collapsedSections[k];
      render();
    };
  });

  document.querySelectorAll('.lesson-row').forEach((btn) => {
    btn.onclick = async () => {
      state.drawerOpen = false;
      state.threadMenuOpen = false;
      await callTool('study_app_focus', { lessonId: btn.dataset.lessonId });
      render();
    };
  });

  // Mentor action buttons
  const l = state.focusDetail?.lesson;
  if (l) {
    const threadChipBtn = document.getElementById('threadChipBtn');
    if (threadChipBtn) {
      threadChipBtn.onclick = () => {
        state.threadMenuOpen = !state.threadMenuOpen;
        render();
      };
    }
    const closeThreadMenuBtn = document.getElementById('closeThreadMenuBtn');
    if (closeThreadMenuBtn) {
      closeThreadMenuBtn.onclick = () => {
        state.threadMenuOpen = false;
        render();
      };
    }
    const newLessonThreadBtn = document.getElementById('newLessonThreadBtn');
    if (newLessonThreadBtn) {
      newLessonThreadBtn.onclick = async () => {
        state.threadMenuOpen = false;
        render();
        await sendToMentor(
          `[课时独立线程：${l.id} | ${l.title}] 请先调用 study_open_studio(lessonId="${l.id}")、study_get_snapshot 和 study_get_lesson 读取本课，按 study-mentor / vibe-learn 教法带我学「${l.title}」：一次只讲一个点，讲完立刻出检验题并用 study_record_answer 更新掌握度。`,
          { forceTarget: 'new', lessonId: l.id, lessonTitle: l.title }
        );
      };
    }
    document.querySelectorAll('.jump-thread-btn').forEach((btn) => {
      btn.onclick = async () => {
        const cid = btn.dataset.cid;
        const title = btn.dataset.title || l.title;
        state.threadMenuOpen = false;
        render();
        await sendToMentor(
          `请只回复我这一条可点击的对话跳转链接，让我一键切进本课专属线程：[${title}](conversation://${cid})`,
          { forceTarget: 'current' }
        );
      };
    });

    const teachBtn = document.getElementById('askTeachBtn');
    if (teachBtn) {
      teachBtn.onclick = () =>
        sendToMentor(
          `[课时学习：${l.id} | ${l.title}] 请先调用 study_open_studio(lessonId="${l.id}")、study_get_snapshot 和 study_get_lesson 读取本课，带我学习「${l.title}」。按 vibe-learn 教法一次只讲一个点，讲完立刻出检验题并用 study_record_answer 记录我的掌握度。`,
          { lessonId: l.id, lessonTitle: l.title }
        );
    }
    const quizBtn = document.getElementById('askQuizBtn');
    if (quizBtn) {
      quizBtn.onclick = () =>
        sendToMentor(
          `请针对「${l.title}」(${l.id})${l.weakestConcept ? ` 当前最弱概念「${l.weakestConcept.title}」` : ''}，给我出一道贴近真实场景的陷阱选择题或闭卷复述题，并把题同步沉淀到黑板。等我作答后按十分制判分并调 study_record_answer。`
        );
    }
    const toggleVoiceDockBtn = document.getElementById('toggleVoiceDockBtn');
    if (toggleVoiceDockBtn) {
      toggleVoiceDockBtn.onclick = () => {
        state.voiceOpen = !state.voiceOpen;
        render();
      };
    }
    const voiceRecMainBtn = document.getElementById('voiceRecMainBtn');
    if (voiceRecMainBtn) {
      voiceRecMainBtn.onclick = () => handleVoiceStartStop(l);
    }
    const voiceRetryBtn = document.getElementById('voiceRetryBtn');
    if (voiceRetryBtn) {
      voiceRetryBtn.onclick = () => handleVoiceRetry(l);
    }
    const voiceCancelBtn = document.getElementById('voiceCancelBtn');
    if (voiceCancelBtn) {
      voiceCancelBtn.onclick = async () => {
        stopVoiceTimers();
        state.voiceRecording = false;
        state.voiceLiveText = '';
        await callVoiceTool({ action: 'cancel' });
        showToast('已取消本次口述录音');
        render();
      };
    }
    const voiceMuteBtn = document.getElementById('voiceMuteBtn');
    if (voiceMuteBtn) {
      voiceMuteBtn.onclick = async () => {
        await callTool('study_app_voice', { action: 'mute' });
        showToast('🔇 已静音');
      };
    }
    const voiceAutoSendChk = document.getElementById('voiceAutoSendChk');
    if (voiceAutoSendChk) {
      voiceAutoSendChk.onchange = () => {
        state.voiceAutoSend = voiceAutoSendChk.checked;
      };
    }
    const voiceSpeakChk = document.getElementById('voiceSpeakChk');
    if (voiceSpeakChk) {
      voiceSpeakChk.onchange = () => {
        state.voiceSpeakReply = voiceSpeakChk.checked;
      };
    }
    const voiceTranscriptInput = document.getElementById('voiceTranscriptInput');
    if (voiceTranscriptInput) {
      voiceTranscriptInput.oninput = (e) => {
        state.voiceTranscript = e.target.value;
      };
    }
    const voiceSendManualBtn = document.getElementById('voiceSendManualBtn');
    if (voiceSendManualBtn) {
      voiceSendManualBtn.onclick = async () => {
        const txt = (document.getElementById('voiceTranscriptInput')?.value || state.voiceTranscript || '').trim();
        if (!txt) return showToast('内容为空');
        await sendToMentor(buildVoiceMentorPrompt(txt, l), { forceTarget: 'current' });
      };
    }
    const toggleCallBtn = document.getElementById('toggleCallDockBtn');
    if (toggleCallBtn) {
      toggleCallBtn.onclick = () => {
        state.callOpen = !state.callOpen;
        render();
      };
    }
    const callDialBtn = document.getElementById('callDialBtn');
    if (callDialBtn) {
      callDialBtn.onclick = () => handleStartInterviewCall();
    }
    const callHangupBtn = document.getElementById('callHangupBtn');
    if (callHangupBtn) {
      callHangupBtn.onclick = () => handleStopInterviewCall(l);
    }
    const callMuteBtn = document.getElementById('callMuteBtn');
    if (callMuteBtn) {
      callMuteBtn.onclick = async () => {
        const r = await callInterviewTool({ action: 'mute' });
        if (r.ok) {
          state.callMuted = !!r.sc?.interviewCall?.muted;
          showToast(state.callMuted ? '🔇 麦克风已静音' : '🎙️ 已恢复收音');
          render();
        }
      };
    }
    const callTrackSelect = document.getElementById('callTrackSelect');
    if (callTrackSelect) {
      callTrackSelect.onchange = (e) => {
        state.callTrack = e.target.value || 'delivery';
      };
    }
    const simpleBtn = document.getElementById('askSimpleBtn');
    if (simpleBtn) {
      simpleBtn.onclick = async () => {
        await callTool('study_set_mode', { mode: 'simple' });
        if (state.catalog) state.catalog.mode = 'simple';
        render();
        sendToMentor(
          `我在「${l.title}」(${l.id}) 卡住了，请切到「大白话降级模式」：删掉所有术语，用生活/学生场景打比方，只讲最核心的一个因果，最后给我一道预测题。`
        );
      };
    }
    const pracBtn = document.getElementById('askPracticeBtn');
    if (pracBtn) {
      pracBtn.onclick = () =>
        sendToMentor(
          `请围绕「${l.title}」(${l.id}) 结合我当前的 10 周实操台账，给我拆一个 10 分钟能做出可见产出的最小动手任务（只给蓝图和提示，不直接替我写完），做完帮我验收并更新台账。`
        );
    }
    const defineKcBtn = document.getElementById('defineKcPromptBtn');
    if (defineKcBtn) {
      defineKcBtn.onclick = () =>
        sendToMentor(`请读取课时 ${l.id}「${l.title}」，调用 study_define_concepts 为它提炼 3–6 个核心知识组件（KC），然后刷新学习工作台。`);
    }
    const genQuizBtn = document.getElementById('genQuizArtifactBtn');
    if (genQuizBtn) {
      genQuizBtn.onclick = () =>
        sendToMentor(`请读取课时 ${l.id}「${l.title}」，调用 study_add_artifact 往黑板生成 1 道互动陷阱选择题(quiz)和 1 张核心对比表(compare)，然后刷新学习工作台。`);
    }

    const approveProp = document.getElementById('approvePropBtn');
    if (approveProp) {
      approveProp.onclick = async () => {
        await callTool('study_resolve_proposal', { lessonId: l.id, decision: 'approve' });
        showToast('👑 恭喜毕业！+40 XP，已加入 FSRS 复习队列');
        render();
      };
    }
    const rejectProp = document.getElementById('rejectPropBtn');
    if (rejectProp) {
      rejectProp.onclick = async () => {
        await callTool('study_resolve_proposal', { lessonId: l.id, decision: 'reject' });
        showToast('已退回提案，继续打磨');
        render();
      };
    }
  }

  // Phone interview controls (learn dock + comprehensive interview tab)
  const callDialBtnCommon = document.getElementById('callDialBtn');
  if (callDialBtnCommon) callDialBtnCommon.onclick = () => handleStartInterviewCall();
  const callHangupBtnCommon = document.getElementById('callHangupBtn');
  if (callHangupBtnCommon) {
    callHangupBtnCommon.onclick = () => handleStopInterviewCall(state.focusDetail?.lesson);
  }
  const callMuteBtnCommon = document.getElementById('callMuteBtn');
  if (callMuteBtnCommon) {
    callMuteBtnCommon.onclick = async () => {
      const r = await callInterviewTool({ action: 'mute' });
      if (r.ok) {
        state.callMuted = !!r.sc?.interviewCall?.muted;
        showToast(state.callMuted ? '🔇 麦克风已静音' : '🎙️ 已恢复收音');
        render();
      }
    };
  }
  const callTrackSelectCommon = document.getElementById('callTrackSelect');
  if (callTrackSelectCommon) {
    callTrackSelectCommon.onchange = (e) => {
      state.callTrack = e.target.value || 'delivery';
    };
  }

  // Explicit real-model learning Q&A
  const aiAskQuestion = document.getElementById('aiAskQuestion');
  if (aiAskQuestion) {
    aiAskQuestion.oninput = (e) => {
      state.aiAskQuestion = e.target.value;
    };
    aiAskQuestion.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        startLearningAsk();
      }
    };
  }
  const aiAskStartBtn = document.getElementById('aiAskStartBtn');
  if (aiAskStartBtn) aiAskStartBtn.onclick = () => startLearningAsk();
  const aiAskCancelBtn = document.getElementById('aiAskCancelBtn');
  if (aiAskCancelBtn) aiAskCancelBtn.onclick = () => cancelLearningAsk();
  const aiAskCopyTaskBtn = document.getElementById('aiAskCopyTaskBtn');
  if (aiAskCopyTaskBtn) {
    aiAskCopyTaskBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(state.aiAskHostTask || '');
        showToast('📋 已复制带 turnId 的宿主任务');
      } catch {
        showToast('复制失败，请手动选择任务文本');
      }
    };
  }
  const aiAskManual = document.getElementById('aiAskManual');
  if (aiAskManual) aiAskManual.oninput = (e) => { state.aiAskManual = e.target.value; };
  const aiAskManualSubmitBtn = document.getElementById('aiAskManualSubmitBtn');
  if (aiAskManualSubmitBtn) aiAskManualSubmitBtn.onclick = () => submitAiAskManual();

  // Explicit real-model text interview
  const interviewTextTrackSelect = document.getElementById('interviewTextTrackSelect');
  if (interviewTextTrackSelect) {
    interviewTextTrackSelect.onchange = (e) => {
      state.interviewTextTrack = e.target.value === 'fde' ? 'fde' : 'delivery';
    };
  }
  const interviewTextQuestion = document.getElementById('interviewTextQuestion');
  if (interviewTextQuestion) interviewTextQuestion.oninput = (e) => { state.interviewTextQuestion = e.target.value; };
  const interviewTextAnswer = document.getElementById('interviewTextAnswer');
  if (interviewTextAnswer) interviewTextAnswer.oninput = (e) => { state.interviewTextAnswer = e.target.value; };
  const interviewTextStartBtn = document.getElementById('interviewTextStartBtn');
  if (interviewTextStartBtn) interviewTextStartBtn.onclick = () => startInterviewText();
  const interviewTextCancelBtn = document.getElementById('interviewTextCancelBtn');
  if (interviewTextCancelBtn) interviewTextCancelBtn.onclick = () => cancelInterviewText();
  const interviewTextCopyTaskBtn = document.getElementById('interviewTextCopyTaskBtn');
  if (interviewTextCopyTaskBtn) {
    interviewTextCopyTaskBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(state.interviewTextHostTask || '');
        showToast('📋 已复制带 turnId 的面试宿主任务');
      } catch {
        showToast('复制失败，请手动选择任务文本');
      }
    };
  }
  const interviewTextManual = document.getElementById('interviewTextManual');
  if (interviewTextManual) interviewTextManual.oninput = (e) => { state.interviewTextManual = e.target.value; };
  const interviewTextManualSubmitBtn = document.getElementById('interviewTextManualSubmitBtn');
  if (interviewTextManualSubmitBtn) interviewTextManualSubmitBtn.onclick = () => submitInterviewTextManual();

  // Four-wolf council controls
  const councilReviewA = document.getElementById('councilReviewA');
  if (councilReviewA) councilReviewA.onchange = (e) => { state.councilReviewA = e.target.value; };
  const councilReviewB = document.getElementById('councilReviewB');
  if (councilReviewB) councilReviewB.onchange = (e) => { state.councilReviewB = e.target.value; };
  const councilSummaryRoute = document.getElementById('councilSummaryRoute');
  if (councilSummaryRoute) councilSummaryRoute.onchange = (e) => { state.councilSummaryRoute = e.target.value; };
  const councilRunBtn = document.getElementById('councilRunBtn');
  if (councilRunBtn) councilRunBtn.onclick = () => startRealCouncilRun();
  const councilRunCancelBtn = document.getElementById('councilRunCancelBtn');
  if (councilRunCancelBtn) councilRunCancelBtn.onclick = () => cancelRealCouncilRun();

  // Four-wolf manual controls
  const councilQuestion = document.getElementById('councilQuestion');
  if (councilQuestion) {
    councilQuestion.oninput = (e) => {
      state.councilQuestion = e.target.value;
      const hostBtn = document.getElementById('councilHostBtn');
      if (hostBtn) hostBtn.disabled = !state.councilQuestion.trim();
    };
  }
  const councilAnswer = document.getElementById('councilAnswer');
  if (councilAnswer) councilAnswer.oninput = (e) => { state.councilAnswer = e.target.value; };
  const councilPrepareBtn = document.getElementById('councilPrepareBtn');
  if (councilPrepareBtn) councilPrepareBtn.onclick = () => prepareCouncil();
  const councilHostBtn = document.getElementById('councilHostBtn');
  if (councilHostBtn) {
    councilHostBtn.onclick = () =>
      sendToMentor(buildCouncilHostPrompt(), { forceTarget: 'current' });
  }
  const councilCopyTaskBtn = document.getElementById('councilCopyTaskBtn');
  if (councilCopyTaskBtn) {
    councilCopyTaskBtn.onclick = async () => {
      const task = buildCouncilHostPrompt();
      try {
        await navigator.clipboard.writeText(task);
        showToast('📋 已复制带 turnId 的会诊任务');
      } catch {
        showToast('复制失败，请手动选择任务文本');
      }
    };
  }
  const councilRefreshBtn = document.getElementById('councilRefreshBtn');
  if (councilRefreshBtn) councilRefreshBtn.onclick = () => loadCouncil('state');
  const councilClearBtn = document.getElementById('councilClearBtn');
  if (councilClearBtn) {
    councilClearBtn.onclick = () => {
      state.councilQuestion = '';
      state.councilAnswer = '';
      render();
    };
  }
  document.querySelectorAll('.submit-wolf-btn').forEach((btn) => {
    btn.onclick = () => submitWolfReview(btn.dataset.roleId, btn.dataset.turnId);
  });
  document.querySelectorAll('.copy-wolf-prompt-btn').forEach((btn) => {
    btn.onclick = async () => {
      const turn = (state.council?.turns || []).find((item) => item.id === btn.dataset.turnId);
      if (!turn) return showToast('回合包尚未加载');
      try {
        await navigator.clipboard.writeText(turn.prompt || '');
        showToast('📋 出诊单已复制');
      } catch (_) {
        showToast('复制失败，请手动选择文本');
      }
    };
  });

  // Local push-to-talk + local speech playback
  const pttHoldBtn = document.getElementById('pttHoldBtn');
  if (pttHoldBtn) {
    pttHoldBtn.onpointerdown = (event) => {
      event.preventDefault();
      startLocalPtt();
    };
    pttHoldBtn.onpointerup = () => stopLocalPtt();
    pttHoldBtn.onpointerleave = () => {
      if (state.pttListening) stopLocalPtt();
    };
    pttHoldBtn.onpointercancel = () => stopLocalPtt();
  }
  const pttCancelBtn = document.getElementById('pttCancelBtn');
  if (pttCancelBtn) pttCancelBtn.onclick = () => cancelLocalPtt();
  const pttSendBtn = document.getElementById('pttSendBtn');
  if (pttSendBtn) {
    pttSendBtn.onclick = () => sendPttToMentor(state.focusDetail?.lesson);
  }
  const pttTranscriptInput = document.getElementById('pttTranscriptInput');
  if (pttTranscriptInput) {
    pttTranscriptInput.oninput = (e) => {
      state.pttText = e.target.value;
    };
  }
  const localSpeakBtn = document.getElementById('localSpeakBtn');
  if (localSpeakBtn) {
    localSpeakBtn.onclick = () =>
      speakLocalText(document.getElementById('pttTranscriptInput')?.value || state.pttText);
  }
  const localCancelSpeechBtn = document.getElementById('localCancelSpeechBtn');
  if (localCancelSpeechBtn) localCancelSpeechBtn.onclick = () => cancelLocalSpeech();
  const voiceSpeakLocalBtn = document.getElementById('voiceSpeakLocalBtn');
  if (voiceSpeakLocalBtn) {
    voiceSpeakLocalBtn.onclick = () =>
      speakLocalText(state.voiceTranscript || document.getElementById('voiceTranscriptInput')?.value || '');
  }
  const voiceCancelSpeakBtn = document.getElementById('voiceCancelSpeakBtn');
  if (voiceCancelSpeakBtn) voiceCancelSpeakBtn.onclick = () => cancelLocalSpeech();

  // Drill KC buttons & SVG nodes
  document.querySelectorAll('.drill-kc-btn, .kc-svg-node').forEach((el) => {
    el.onclick = () => {
      if (!l) return;
      const kc = el.dataset.kcTitle;
      sendToMentor(`请针对课时 ${l.id}「${l.title}」中的概念「${kc}」给我精讲一遍，并出一道易错检验题，作答后更新该概念的 BKT 掌握度。`);
    };
  });

  // Notes
  document.querySelectorAll('[data-note-filter]').forEach((btn) => {
    btn.onclick = () => { state.noteFilter = btn.dataset.noteFilter; render(); };
  });

  const saveNoteBtn = document.getElementById('saveNoteBtn');
  if (saveNoteBtn && l) {
    saveNoteBtn.onclick = async () => {
      const zone = document.getElementById('noteZoneInput')?.value || 'record';
      const title = document.getElementById('noteTitleInput')?.value?.trim();
      const text = document.getElementById('noteTextInput')?.value?.trim();
      if (!title || !text) return showToast('请填写笔记标题和内容');
      saveNoteBtn.disabled = true;
      const saved = await callTool('study_save_note', { lessonId: l.id, zone, title, text });
      saveNoteBtn.disabled = false;
      if (!saved?.note) return;
      render();
      showToast('💾 笔记已保存');
    };
  }

  document.querySelectorAll('.del-note-btn').forEach((btn) => {
    btn.onclick = async () => {
      const nid = btn.dataset.noteId;
      if (state.armedDeleteNote !== nid) {
        state.armedDeleteNote = nid;
        render();
        return;
      }
      state.armedDeleteNote = null;
      if (!await callTool('study_app_delete_note', { lessonId: l.id, noteId: nid })) return;
      render();
      showToast('已删除笔记');
    };
  });

  // Interactive Quiz options on Blackboard
  document.querySelectorAll('.quiz-opt').forEach((btn) => {
    btn.onclick = async () => {
      const artId = btn.dataset.artId;
      if (state.quizSelections[artId]) return;
      const optId = btn.dataset.optId;
      const correctAns = btn.dataset.correct;
      state.quizSelections[artId] = optId;
      render();
      if (correctAns && l) {
        const isCorrect = optId === correctAns;
        await callTool('study_record_answer', {
          lessonId: l.id,
          concept: btn.dataset.concept || undefined,
          correct: isCorrect,
          question: btn.dataset.q,
          learnerAnswer: optId,
          rationale: isCorrect ? '黑板互动题一次答对' : `黑板互动题选了 ${optId}，正确答案 ${correctAns}`,
        });
        showToast(isCorrect ? '🎉 答对了！+15 XP，掌握度已更新' : '💡 答错了，掌握度已更新，看看下方解析');
        render();
      }
    };
  });

  // Copy code buttons
  document.querySelectorAll('.copy-code-btn').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.code || '');
        showToast('📋 已复制');
      } catch (_) {
        showToast('复制失败，请手动选中复制');
      }
    };
  });

  // Ledger actions
  document.querySelectorAll('.ledger-toggle-btn').forEach((btn) => {
    btn.onclick = async () => {
      await callTool('study_update_ledger', {
        week: btn.dataset.week,
        itemIndex: Number(btn.dataset.idx),
        status: btn.dataset.next,
      });
      showToast(btn.dataset.next === 'done' ? '✅ 实操项已验收！+30 XP' : '已重置为待办');
      render();
    };
  });

  document.querySelectorAll('.ledger-do-btn').forEach((btn) => {
    btn.onclick = () => {
      sendToMentor(
        `我想动手完成 10 周台账 ${btn.dataset.week} 的实操项：「${btn.dataset.title}」。请按 vibe-learn 做法题教法先给 3–5 步蓝图，然后一步步带我在电脑上做完并验收，通过后调用 study_update_ledger 帮我打勾。`
      );
    };
  });

  // Review actions
  document.querySelectorAll('.reveal-review-btn').forEach((btn) => {
    btn.onclick = () => {
      state.revealedReviewIds[btn.dataset.lid] = true;
      render();
    };
  });

  document.querySelectorAll('.oral-review-btn').forEach((btn) => {
    btn.onclick = () => {
      sendToMentor(
        `请对我进行「${btn.dataset.title}」(${btn.dataset.lid}) 的闭卷口头抽查（先不给我看答案），检验完后帮我调用 study_record_review 记录 FSRS 间隔复习评分。`
      );
    };
  });

  document.querySelectorAll('.fsrs-btn').forEach((btn) => {
    btn.onclick = async () => {
      const lid = btn.dataset.lid;
      const rating = Number(btn.dataset.rating);
      delete state.revealedReviewIds[lid];
      const res = await callTool('study_record_review', { lessonId: lid, rating });
      if (res?.fsrs) {
        showToast(`✅ FSRS 已排期：${res.fsrs.intervalDays} 天后再复习（+20 XP）`);
      }
      render();
    };
  });

  for (const button of document.querySelectorAll('[data-starter]')) {
    button.onclick = async () => {
      button.disabled = true;
      const result = await callTool('study_import_starter', {});
      button.disabled = false;
      if (result?.courseId) {
        state.mainView = 'learn';
        render();
        showToast('入门课已在课程列表中');
      }
    };
  }

  // Import actions
  const impFolderBtn = document.getElementById('impFolderBtn');
  if (impFolderBtn) {
    impFolderBtn.onclick = async () => {
      const title = document.getElementById('impFolderTitle')?.value?.trim();
      const folderPath = document.getElementById('impFolderPath')?.value?.trim();
      if (!folderPath) return showToast('请填写文件夹绝对路径');
      const res = await callTool('study_import_folder', { title: title || undefined, folderPath });
      if (res?.courseId) {
        state.mainView = 'learn';
        showToast('✅ 文件夹课程导入成功！');
        render();
      }
    };
  }

  const impMdBtn = document.getElementById('impMdBtn');
  if (impMdBtn) {
    impMdBtn.onclick = async () => {
      const title = document.getElementById('impMdTitle')?.value?.trim();
      const markdown = document.getElementById('impMdContent')?.value?.trim();
      if (!title || !markdown) return showToast('请填写课程标题和 Markdown 内容');
      const res = await callTool('study_import_markdown', { title, markdown });
      if (res?.courseId) {
        state.mainView = 'learn';
        showToast('✅ Markdown 课程创建成功！');
        render();
      }
    };
  }
}

/* ---------------- MCP App Lifecycle ---------------- */

function applyContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  state.loading = false;
  const sc = result?.structuredContent;
  if (sc) {
    if (sc.catalog) state.catalog = sc.catalog;
    if (sc.focusDetail !== undefined) state.focusDetail = sc.focusDetail;
    if (sc.telemetry) {
      state.telemetry = sc.telemetry;
      state.telemetryError = null;
    }
    if (sc.initialTab) {
      if (['ledger', 'review', 'import', 'orca', 'hub', 'dispatch', 'council', 'interview'].includes(sc.initialTab)) {
        state.mainView = sc.initialTab;
      } else {
        state.mainView = 'learn';
        state.subTab = sc.initialTab;
      }
    }
    if (sc.council !== undefined) adoptCouncil(sc.council);
  }
  render();
  if (!standaloneMode && !state.telemetry && !state.telemetryLoading && capabilityEnabled('telemetry')) {
    refreshTelemetry(false);
  }
  if (state.mainView === 'hub' && capabilityEnabled('hub') && !state.hub && !state.hubLoading) {
    loadHub('audit');
  }
  if (state.mainView === 'dispatch' && capabilityEnabled('dispatch') && !state.dispatch && !state.dispatchLoading) {
    callDispatch('state');
  }
  if (state.mainView === 'council' && capabilityEnabled('council')) {
    loadCouncil('state');
  }
};

app.onhostcontextchanged = (ctx) => applyContext(ctx);

async function boot() {
  state.pttSupported = Boolean(getSpeechRecognitionCtor());
  state.interviewHistory = loadInterviewHistory();
  bindPttKeyboard();
  render();
  try {
    if (standaloneMode) {
      applyDocumentTheme('dark');
      await callTool('study_app_state', {});
      state.loading = false;
      render();
      // Poll state periodically in standalone web mode so external AI updates reflect automatically
      const canRefresh = () => !document.hidden && !state.voiceRecording && !state.callActive &&
        !document.activeElement?.matches('input, textarea, select, [contenteditable]') &&
        ![...document.querySelectorAll('textarea, input[type=text], input:not([type])')]
          .some(field => field.value !== field.defaultValue);
      let refreshing = false;
      setInterval(async () => {
        if (refreshing || !canRefresh()) return;
        refreshing = true;
        try {
          if (await callTool('study_app_state', {}, canRefresh)) render();
        } finally { refreshing = false; }
      }, 8_000);
      return;
    }
    await app.connect();
    state.hostCapabilities = app.getHostCapabilities?.() || {};
    applyContext(app.getHostContext?.());
    // If opened without pre-populated structuredContent, pull fresh state
    if (!state.catalog) {
      await callTool('study_app_state', {});
      state.loading = false;
      render();
    }
    // Non-blocking background hydration for live Orca status & multi-model quotas (0 chat tokens)
    if (capabilityEnabled('telemetry')) refreshTelemetry(false);
    setInterval(() => {
      if (!document.hidden && capabilityEnabled('telemetry')) refreshTelemetry(false);
    }, 60_000);
  } catch (e) {
    state.loading = false;
    const root = document.getElementById('root');
    if (root) {
      root.innerHTML = `<div class="empty-state">连接宿主失败：${esc(e?.message || e)}</div>`;
    }
  }
}

boot();
