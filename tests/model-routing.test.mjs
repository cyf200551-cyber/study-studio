import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveModelRoutes, selectModelRoute, getModelRoute } from '../server/model-routes.mjs';
import { computeCapabilities } from '../server/capabilities.mjs';

test('built-in routes are gated by credential env without leaking secrets', () => {
  const empty = resolveModelRoutes({});
  assert.equal(empty.find((route) => route.id === 'host').available, true);
  assert.equal(empty.find((route) => route.id === 'dsh').available, false);
  assert.match(empty.find((route) => route.id === 'dsh').unavailableReason, /DEEPSEEK_API_KEY/);

  const configured = resolveModelRoutes({ DEEPSEEK_API_KEY: 'sk-secret-value', GLM_API_KEY: 'glm-secret' });
  assert.equal(configured.find((route) => route.id === 'dsh').available, true);
  assert.equal(configured.find((route) => route.id === 'glm').available, true);
  assert.equal(configured.find((route) => route.id === 'kimi').available, false);
  assert.doesNotMatch(JSON.stringify(configured), /sk-secret-value|glm-secret/);
});

test('custom routes parse safely and invalid entries are ignored', () => {
  const routes = resolveModelRoutes({
    STUDY_MODEL_ROUTES: JSON.stringify([
      { id: 'local1', label: 'Local', kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1' },
      { id: 'bad id', label: 'Bad' },
      { id: 'host', label: 'Shadow builtin' },
      { id: 'api1', label: 'API 1', model: 'x', credentialEnv: 'CUSTOM_KEY' },
    ]),
    CUSTOM_KEY: 'present',
  });
  assert.ok(routes.some((route) => route.id === 'local1' && route.available));
  assert.ok(routes.some((route) => route.id === 'api1' && route.available));
  assert.equal(routes.filter((route) => route.id === 'host').length, 1);
  assert.equal(routes.some((route) => route.id === 'bad id'), false);
});

test('explicit route selection rejects unknown and unavailable routes', () => {
  const routes = resolveModelRoutes({ DEEPSEEK_API_KEY: 'fixture' });
  assert.equal(selectModelRoute({ routeId: 'dsh' }, routes).id, 'dsh');
  assert.throws(() => selectModelRoute({ routeId: 'kimi' }, routes), /未配置凭据/);
  assert.throws(() => selectModelRoute({ routeId: 'does-not-exist' }, routes), /未知模型路由/);
  assert.equal(getModelRoute('host', {}).available, true);
});

test('optional capability gates default closed and open only with explicit config', () => {
  const closed = computeCapabilities({});
  for (const name of ['telemetry', 'dshImport', 'dispatch', 'hub', 'voice', 'interview']) {
    assert.equal(closed[name].enabled, false, name);
    assert.ok(closed[name].reason, name);
  }
  assert.equal(closed.council.enabled, true);
  assert.equal(closed.localSpeech.enabled, true);

  const open = computeCapabilities({
    STUDY_ENABLE_TELEMETRY: '1',
    STUDY_ENABLE_DSH_IMPORT: '1',
    STUDY_ENABLE_DISPATCH: '1',
    STUDY_WORKSPACE: 'C:/fixture-workspace',
    STUDY_ENABLE_HUB: '1',
    STUDY_SHARED_HUB_URL: 'file:///fixture/hub.mjs',
    DASHSCOPE_API_KEY: 'fixture',
  });
  for (const name of ['telemetry', 'dshImport', 'dispatch', 'hub', 'voice', 'interview']) {
    assert.equal(open[name].enabled, true, name);
  }
  assert.equal(computeCapabilities({ DASHSCOPE_API_KEY: 'x', STUDY_ENABLE_VOICE: '0' }).voice.enabled, false);
  assert.equal(computeCapabilities({ STUDY_ENABLE_COUNCIL: '0' }).council.enabled, false);
  assert.equal(computeCapabilities({ STUDY_ENABLE_DISPATCH: '1' }).dispatch.enabled, false);
});

test('capability payload never contains credential values', () => {
  const caps = computeCapabilities({
    DASHSCOPE_API_KEY: 'dash-secret',
    DEEPSEEK_API_KEY: 'deep-secret',
    STUDY_ENABLE_TELEMETRY: '1',
  });
  const serialized = JSON.stringify(caps);
  assert.doesNotMatch(serialized, /dash-secret|deep-secret/);
});
