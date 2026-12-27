export const isSubmitted = (s) => !!(s && (s.submitted_at || (s.score !== null && s.score !== undefined)
  || ['submitted', 'graded', 'pending_review'].includes(s.workflow_state)));

export const isScored = (s) => !!(s && s.score !== null && s.score !== undefined && Number(s.score) > 0);

export const needsLabWork = (s) => !isScored(s);

// Cloud credentials alone may arrive before sandbox provisioning finishes.
export const isReadyToSubmit = (labState) => labState?.state === 'ready' && labState.live === true;

// A sandbox that goes from in-creation to terminating/not-started without
// ever reaching ready has failed provisioning. Give it one fresh start, then
// stop tying up a worker; a separate repair run can retry on a clean runner.
export function provisioningTracker(maxFailedCycles = 2) {
  let creating = false;
  let failedCycles = 0;
  return {
    observe(labState) {
      const state = labState?.state;
      if (isReadyToSubmit(labState)) { creating = false; failedCycles = 0; return false; }
      if (state === 'failed') return true;
      if (state === 'starting') { creating = true; return false; }
      if (creating && (state === 'not-started' || state === 'terminating' || /Lab status:\s*terminating/i.test(labState?.raw || ''))) {
        failedCycles++;
        creating = false;
      }
      return failedCycles >= maxFailedCycles;
    },
    get failedCycles() { return failedCycles; },
  };
}

export function unscoredTouched(assignments, touchedIds) {
  return assignments.filter((a) => touchedIds.has(a.id) && needsLabWork(a.submission))
    .map((a) => `${a.id}:${a.name}`);
}

// Never copy HTML, login forms, or cloud credential panel contents to CI logs.
export function classifyLabResponse(readyText = '', accessText = '') {
  const both = readyText + '\n' + accessText;
  const state =
    /INVALID_SESSION|signup\.php|form=login|signin/i.test(both) ? 'session-lost' :
    // "ready" is checked BEFORE "failed": a lab whose sandbox is up can still
    // carry a stale CREATE_FAILED line in the access panel, and the working
    // order (ready first) is what let those labs be submitted.
    /Lab status:\s*ready/i.test(readyText) && !/ended/i.test(accessText) ? 'ready' :
    /CREATE_FAILED|lab is in [a-z_]*fail|lab status:\s*fail/i.test(both) ? 'failed' :
    /Lab status:\s*(?:terminating|terminated|shutting down)/i.test(readyText) ? 'terminating' :
    /not started/i.test(readyText) ? 'not-started' :
    /in creation|starting|provisioning|pending/i.test(readyText) ? 'starting' :
    /not started/i.test(accessText) ? 'not-started' :
    /ended/i.test(both) ? 'ended' : 'unknown';
  return { state, live: /AWS CLI:/i.test(accessText),
    raw: state === 'failed' && /CREATE_FAILED/i.test(both) ? 'CREATE_FAILED' : state };
}

export function checkProvisioning(tracker, status) {
  if (!tracker.observe(status)) return;
  if (status.state === 'failed') throw Error('sandbox provisioning failed: ' + status.raw);
  throw Error('sandbox provisioning stopped before ready (' + tracker.failedCycles + ' cycles)');
}
