import fs from 'node:fs';

const report = JSON.parse(fs.readFileSync(process.env.REPORT, 'utf8'));
const isSageMaker = (name) => /^316-\[AI\]-Lab- Amazon SageMaker - Training a machine-learning model$/i.test(name || '');
const ignored = report.lab.pending.filter(a => isSageMaker(a.name));
const requiredLabs = report.lab.pending.filter(a => !isSageMaker(a.name));
const output = {
  course_id: report.course_id,
  need_kcs: String(report.kc.pending.length > 0),
  need_labs: String(requiredLabs.length + report.activity.pending.length > 0),
  target_labs: report.lab.total - report.lab.sagemaker_count,
  target_acts: report.activity.total,
  target_kcs: report.kc.total,
};
if (!Number.isInteger(output.course_id) || output.course_id <= 0) throw Error('Missing course ID');
if (report.lab.total < 1 || report.activity.total < 1 || report.kc.total < 1) throw Error('Incomplete inventory');
if (report.lab.sagemaker_count !== 1) throw Error('Expected exactly one SageMaker training lab');
fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(output).map(([k,v]) => `${k}=${v}\n`).join(''));
console.log(JSON.stringify({ event: 'plan', course_id: output.course_id,
  pending_kcs: report.kc.pending.length, pending_labs: requiredLabs.length,
  pending_activities: report.activity.pending.length, ignored_sagemaker: ignored.length }));
