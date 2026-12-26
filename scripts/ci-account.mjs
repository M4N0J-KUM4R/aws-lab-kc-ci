import fs from 'node:fs';

const id = process.env.ACCOUNT_ID;
if (!/^[A-Za-z0-9_-]+$/.test(id || '')) throw Error('Set ACCOUNT_ID');
const rows = JSON.parse(fs.readFileSync(new URL('../accounts.json', import.meta.url), 'utf8'));
const row = rows.find(value => value.account === id);
if (!row) throw Error(`Unknown account ${id}`);
for (const key of ['account', 'course_id', 'email', 'password_secret', 'labs_expect', 'activities_expect', 'kcs_expect']) {
  if (row[key] === undefined || row[key] === null || row[key] === '') throw Error(`Missing ${key} for ${id}`);
  console.log(`${key}=${row[key]}`);
}
