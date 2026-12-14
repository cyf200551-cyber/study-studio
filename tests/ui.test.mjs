import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('UI source wires explicit routing, council, interview and local speech', () => {
  const source = fs.readFileSync('ui/src/app.js', 'utf8');
  for (const marker of [
    'modelRouteSelect',
    'study_app_set_model_route',
    'study_app_council',
    'study_app_ask',
    'study_app_interview_text',
    'councilRunBtn',
    'study_submit_turn',
    '四狼教子',
    '综合面试',
    'pttHoldBtn',
    'startLocalPtt',
    'cancelLocalPtt',
    'speechSynthesis',
    'cancelLocalSpeech',
    'localCancelSpeechBtn',
  ]) {
    assert.ok(source.includes(marker), marker);
  }
  assert.match(source, /speechSynthesis\?\.cancel/);
  assert.match(source, /!standaloneMode && capabilityEnabled\('dispatch'\)/);
  assert.match(source, /!standaloneMode && capabilityEnabled\('hub'\)/);
});

test('built UI artifact contains the new entry points and local cancel control', () => {
  const dist = fs.readFileSync('ui/dist/app.html', 'utf8');
  for (const marker of [
    'modelRouteSelect',
    '四狼教子',
    '综合面试',
    'pttHoldBtn',
    'localCancelSpeechBtn',
    'speechSynthesis',
    'study_submit_turn',
    'study_app_ask',
    'study_app_interview_text',
    '真实多模型会诊',
  ]) {
    assert.ok(dist.includes(marker), marker);
  }
});
