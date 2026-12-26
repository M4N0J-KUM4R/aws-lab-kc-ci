// A single-item job previously stopped on its first pre-launch timeout,
// even when KC_PASSES allowed more. Never retry a gate or an unknown error.
export function isTransientKcLaunch(error) {
  return /^(?:Error: )?(?:SCORM content did not load|LTI popup did not open)$/.test(String(error));
}

export function retryFailedLaunch(results, pass, maxPasses) {
  return results.length === 1 && pass === 1 && pass < maxPasses
    && isTransientKcLaunch(results[0].error);
}
