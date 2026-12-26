import fs from 'node:fs';

const all = JSON.parse(fs.readFileSync(new URL('../accounts.json', import.meta.url), 'utf8'));
if (!Array.isArray(all) || !all.length) throw Error('accounts.json must contain at least one account');

const names = new Set();
for (const row of all) {
  if (!/^[a-zA-Z0-9_-]+$/.test(row.account || '')) throw Error('Invalid account ID');
  if (names.has(row.account)) throw Error(`Duplicate account ${row.account}`);
  names.add(row.account);
  if (!Number.isInteger(row.course_id) || row.course_id <= 0) throw Error(`Invalid course ID for ${row.account}`);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email || '')) throw Error(`Invalid email for ${row.account}`);
  if (!/^[A-Z][A-Z0-9_]+$/.test(row.password_secret || '')) throw Error(`Invalid secret name for ${row.account}`);
  if (!Number.isInteger(row.labs_expect) || !Number.isInteger(row.kcs_expect)) throw Error(`Invalid targets for ${row.account}`);
}

const selected = (process.env.ACCOUNT_FILTER || '').trim();
const wanted = selected ? new Set(selected.split(',').map(s => s.trim()).filter(Boolean)) : null;
if (wanted) for (const name of wanted) if (!names.has(name)) throw Error(`Unknown account: ${name}`);
const accounts = wanted ? all.filter(row => wanted.has(row.account)) : all;
if (!accounts.length) throw Error('No accounts selected');

// The lanes of one account run in sequence, not side by side: labs and KCs
// share the single Vocareum session of that student. So the matrix carries
// accounts, not account/lane pairs.
const work = accounts.map(row => ({ ...row }));
console.log(`account_matrix=${JSON.stringify({ include: work })}`);
console.log(`verify_matrix=${JSON.stringify({ include: accounts })}`);
console.log(`account_count=${accounts.length}`);
