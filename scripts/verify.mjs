// Final state check, straight from the Canvas API. This is the only evidence
// that counts: the workbench UI and the Vocareum side are not proof.
//
// LABS_EXPECT / KCS_EXPECT are the targets; LABS_STRICT=1 also requires every
// lab to carry a score (a lab can be submitted and still be ungraded).
import fs from 'fs';
import { request } from 'playwright-core';

const env = process.env;
const statePath = env.CCET_STATE;
const courseId = Number(env.CCET_COURSE_ID);
const labsExpect = Number(env.LABS_EXPECT || 59);
const actsExpect = Number(env.ACTS_EXPECT || 11);
const kcsExpect = Number(env.KCS_EXPECT || 91);
const strict = env.LABS_STRICT === '1';
const verifyKind = env.VERIFY_KIND || 'both';
const ignoreSageMaker = env.VERIFY_IGNORE_SAGEMAKER === '1';
if (!['all', 'both', 'kcs', 'labs', 'lab-activities', 'activities'].includes(verifyKind)) throw Error('Invalid VERIFY_KIND');

if (!statePath || !fs.existsSync(statePath) || !courseId) {
  console.error('Set CCET_STATE and CCET_COURSE_ID.');
  process.exit(2);
}

// Read only: reuse login's saved cookies without launching a second browser.
const api = await request.newContext({ storageState: statePath });
try {
  const origin = 'https://awsrestart.instructure.com';
  const all = [];
  let next = `${origin}/api/v1/courses/${courseId}/assignments?per_page=100&include[]=submission`;
  while (next) {
    const r = await api.get(next, { timeout: 30000, maxRedirects: 0 });
    if (!r.ok()) throw Error('Canvas ' + r.status());
    all.push(...(await r.json()));
    next = ((r.headers()['link'] || '').match(/<([^>]+)>; rel="next"/) || [])[1];
  }
  const shaped = all.map((a) => ({
    id: a.id, name: a.name, tool: (a.external_tool_tag_attributes || {}).url || '',
    score: a.submission?.score, ws: a.submission?.workflow_state, at: a.submission?.submitted_at,
  }));

  const voc = shaped.filter((a) => /vocareum/.test(a.tool));
  const allLabs = voc.filter((a) => /-Lab\b/.test(a.name));
  const ignoredLabs = ignoreSageMaker
    ? allLabs.filter((a) => /^316-\[AI\]-Lab- Amazon SageMaker - Training a machine-learning model$/i.test(a.name))
    : [];
  const ignoredIds = new Set(ignoredLabs.map((a) => a.id));
  const labs = allLabs.filter((a) => !ignoredIds.has(a.id));
  const acts = voc.filter((a) => /-Activity\b/.test(a.name));
  const kcs = shaped.filter((a) => /^KC\b/.test(a.name));
  const scored = (a) => a.score !== null && a.score !== undefined && Number(a.score) > 0;
  const submitted = (a) => !!a.at || ['submitted', 'graded', 'pending_review'].includes(a.ws || '');

  const bucket = (arr) => ({
    total: arr.length,
    scored: arr.filter(scored).length,
    submitted: arr.filter((a) => submitted(a) && !scored(a)).length,
    notSubmitted: arr.filter((a) => !submitted(a)).map((a) => `${a.id}:${a.name}`),
  });

  const labsState = bucket(labs);
  const actsState = bucket(acts);
  const kcsState = {
    total: kcs.length,
    at100: kcs.filter((a) => a.score === 100).length,
    other: kcs.filter((a) => a.score !== 100)
      .map((a) => `${a.id}:${a.name}:${JSON.stringify(a.score)}`),
  };

  const report = {
    event: 'verify',
    courseId,
    labs: { ...labsState, done: labsState.scored + labsState.submitted,
      ignored: ignoredLabs.map((a) => ({ id: a.id, name: a.name, score: a.score })) },
    activities: { ...actsState, done: actsState.scored + actsState.submitted },
    kcs: kcsState,
  };

  const labsDone = labsState.scored + labsState.submitted;
  const problems = [];
  if (['all', 'both', 'labs', 'lab-activities'].includes(verifyKind) && labsDone !== labsExpect) problems.push(`labs ${labsDone}/${labsExpect}`);
  if (['all', 'both', 'labs', 'lab-activities'].includes(verifyKind) && strict && labsState.scored !== labsExpect) problems.push(`labs scored ${labsState.scored}/${labsExpect}`);
  if (['all', 'lab-activities', 'activities'].includes(verifyKind) && actsState.scored + actsState.submitted !== actsExpect) problems.push(`activities ${actsState.scored + actsState.submitted}/${actsExpect}`);
  if (['all', 'lab-activities', 'activities'].includes(verifyKind) && strict && actsState.scored !== actsExpect) problems.push(`activities scored ${actsState.scored}/${actsExpect}`);
  if (['all', 'both', 'kcs'].includes(verifyKind) && kcsState.at100 !== kcsExpect) problems.push(`kcs at 100 ${kcsState.at100}/${kcsExpect}`);

  report.ok = problems.length === 0;
  report.problems = problems;
  console.log(JSON.stringify(report, null, 1));
  if (env.VERIFY_REPORT) fs.writeFileSync(env.VERIFY_REPORT, JSON.stringify(report, null, 1));
  process.exitCode = report.ok ? 0 : 1;
} finally {
  await api.dispose();
}
