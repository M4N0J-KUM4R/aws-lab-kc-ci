export const isSubmitted = (s) => !!(s && (s.submitted_at || (s.score !== null && s.score !== undefined)
  || ['submitted', 'graded', 'pending_review'].includes(s.workflow_state)));

export const isScored = (s) => !!(s && s.score !== null && s.score !== undefined && Number(s.score) > 0);

export const needsLabWork = (s) => !isScored(s);

// Cloud credentials alone may arrive before sandbox provisioning finishes.
export const isReadyToSubmit = (labState) => labState?.state === 'ready' && labState.live === true;

export function unscoredTouched(assignments, touchedIds) {
  return assignments.filter((a) => touchedIds.has(a.id) && needsLabWork(a.submission))
    .map((a) => `${a.id}:${a.name}`);
}
