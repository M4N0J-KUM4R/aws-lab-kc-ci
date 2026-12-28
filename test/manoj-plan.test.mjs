import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('only the SageMaker training lab is ignored; other pending work remains required', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manoj-plan-'));
  try {
    const report = {
      course_id: 4722,
      kc: { total: 91, pending: [{ id: 1, name: 'KC' }] },
      lab: { total: 59, sagemaker_count: 1, pending: [
        { id: 2, name: '316-[AI]-Lab- Amazon SageMaker - Training a machine-learning model' },
        { id: 3, name: 'Other-Lab' },
      ] },
      activity: { total: 11, pending: [{ id: 4, name: 'Other-Activity' }] },
    };
    const input = path.join(dir, 'report.json');
    const output = path.join(dir, 'output.txt');
    fs.writeFileSync(input, JSON.stringify(report));
    const result = spawnSync(process.execPath, [new URL('../scripts/manoj-plan.mjs', import.meta.url).pathname],
      { env: { ...process.env, REPORT: input, GITHUB_OUTPUT: output }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const data = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
    assert.equal(data.need_kcs, 'true');
    assert.equal(data.need_labs, 'true');
    assert.equal(data.target_labs, '58');
    assert.equal(data.target_acts, '11');
    assert.equal(data.target_kcs, '91');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
