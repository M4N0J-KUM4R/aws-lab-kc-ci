import test from 'node:test';
import assert from 'node:assert/strict';
import { isSubmitted, isScored, isReadyToSubmit, needsLabWork, unscoredTouched, provisioningTracker, classifyLabResponse, checkProvisioning } from '../scripts/lab-status.mjs';

test('a submitted but ungraded lab remains pending and missing', () => {
  const s = { workflow_state: 'submitted', submitted_at: '2026-12-26T10:00:00Z', score: null };
  assert.equal(isSubmitted(s), true);
  assert.equal(isScored(s), false);
  assert.equal(needsLabWork(s), true);
  assert.deepEqual(unscoredTouched([{ id: 42, name: 'Lab', submission: s }], new Set([42])), ['42:Lab']);
});

test('a scored lab is skipped by the repair pass', () => {
  const s = { workflow_state: 'graded', submitted_at: '2026-12-26T10:00:00Z', score: 1 };
  assert.equal(needsLabWork(s), false);
  assert.deepEqual(unscoredTouched([{ id: 42, name: 'Lab', submission: s }], new Set([42])), []);
});

test('a zero-score or never-submitted lab remains pending', () => {
  assert.equal(needsLabWork({ workflow_state: 'graded', score: 0 }), true);
  assert.equal(needsLabWork(null), true);
});

test('a sandbox needs both live credentials and ready provisioning before submit', () => {
  assert.equal(isReadyToSubmit({ state: 'starting', live: true }), false);
  assert.equal(isReadyToSubmit({ state: 'ready', live: false }), false);
  assert.equal(isReadyToSubmit({ state: 'ready', live: true }), true);
});

test('one completed but unready provisioning cycle retries immediately', () => {
  const t = provisioningTracker();
  assert.equal(t.observe({ state: 'starting', raw: 'Lab status: in creation' }), false);
  assert.equal(t.observe({ state: 'unknown', raw: 'Lab status: terminating' }), false);
  assert.equal(t.observe({ state: 'not-started', raw: 'Lab status: not started' }), true);
  assert.equal(t.failedCycles, 1);
  assert.throws(() => {
    const next = provisioningTracker();
    next.observe({ state: 'starting' });
    next.observe({ state: 'terminating' });
    checkProvisioning(next, { state: 'not-started' });
  }, /failed before ready/);
});

test('ready provisioning resets the failed-cycle budget', () => {
  const t = provisioningTracker();
  t.observe({ state: 'starting' });
  t.observe({ state: 'terminating' });
  assert.equal(t.observe({ state: 'ready', live: false }), false);
  assert.equal(t.failedCycles, 0);
  assert.equal(t.observe({ state: 'ready', live: true }), false);
  assert.equal(t.failedCycles, 0);
  assert.equal(t.observe({ state: 'failed' }), true);
});

test('explicit failure outranks mixed provisioning text and aborts the wait', () => {
  const s = classifyLabResponse('Lab status: in creation', 'Lab is in CREATE_FAILED state');
  assert.equal(s.state, 'failed');
  assert.throws(() => checkProvisioning(provisioningTracker(), s), /CREATE_FAILED/);
});

test('invalid sessions and termination are not reported as live provisioning', () => {
  assert.equal(classifyLabResponse('<ERROR:INVALID_SESSION>', '').state, 'session-lost');
  for (const state of ['terminating', 'terminated', 'shutting down']) {
    assert.equal(classifyLabResponse('Lab status: '+state, '').state, 'terminating');
  }
});

test('status logs contain only bounded labels, not credentials or response HTML', () => {
  const s = classifyLabResponse('Lab status: ready', '<b>AWS CLI:</b> private-marker');
  assert.equal(isReadyToSubmit(s), true);
  assert.equal(s.raw, 'ready');
  assert.equal(JSON.stringify(s).includes('private-marker'), false);
});
