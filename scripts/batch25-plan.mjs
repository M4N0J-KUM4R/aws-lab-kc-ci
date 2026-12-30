import fs from 'node:fs';

const report = JSON.parse(fs.readFileSync(process.env.REPORT, 'utf8'));
const output = {
  course_id: report.course_id,
  need_labs: String(report.lab.pending.length + report.activity.pending.length > 0),
  target_labs: report.lab.total,
  target_acts: report.activity.total,
  target_kcs: report.kc.total,
};
if (!Number.isInteger(output.course_id) || output.course_id <= 0) throw Error('Missing course ID');
if (report.lab.total < 1 || report.activity.total < 1 || report.kc.total < 1) throw Error('Incomplete inventory');
if (report.lab.sagemaker_count !== 1) throw Error('Expected exactly one SageMaker training lab');
fs.appendFileSync(process.env.GITHUB_OUTPUT,
  Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join(''));
console.log(JSON.stringify({ event: 'plan', course_id: output.course_id,
  pending_kcs: report.kc.pending.length, pending_labs: report.lab.pending.length,
  pending_activities: report.activity.pending.length, sagemaker_included: true }));
