import test from 'node:test';
import assert from 'node:assert/strict';
import { retryFailedLaunch } from '../scripts/kc-retry.mjs';

test('an isolated launch timeout gets at most one retry inside the pass budget', () => {
  for (const error of ['Error: SCORM content did not load', 'Error: LTI popup did not open']) {
    assert.equal(retryFailedLaunch([{ error }], 1, 3), true);
    assert.equal(retryFailedLaunch([{ error }], 2, 3), false);
    assert.equal(retryFailedLaunch([{ error }], 1, 1), false);
  }
});

test('gates, post-launch errors and empty batches are not retried', () => {
  for (const r of [[], [{}], [{ error: 'SCORM sign-in required' }], [{ error: 'PREREQUISITES_LOCKED' }],
    [{ error: 'submission timed out' }]]) assert.equal(retryFailedLaunch(r, 1, 3), false);
});
