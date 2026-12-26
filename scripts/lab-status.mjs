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
      if (state === 'ready') { creating = false; failedCycles = 0; return false; }
      if (state === 'failed') return true;
      if (state === 'starting') { creating = true; return false; }
      if (creating && (state === 'not-started' || /Lab status:\s*terminating/i.test(labState?.raw || ''))) {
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
