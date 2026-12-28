import fs from 'node:fs';

const rows = JSON.parse(fs.readFileSync(new URL('../manoj-accounts.json', import.meta.url), 'utf8'));
const ids = new Set();
for (const row of rows) {
  if (!/^[A-Za-z0-9_-]+$/.test(row.account || '') || ids.has(row.account)) throw Error('Invalid or duplicate account ID');
  ids.add(row.account);
  if (!/^[A-Z][A-Z0-9_]+$/.test(row.password_secret || '')) throw Error(`Invalid secret name for ${row.account}`);
  if (row.credential_available && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email || '')) throw Error(`Invalid email for ${row.account}`);
  if (!Number.isInteger(row.sheet_row) || row.sheet_row < 2) throw Error(`Invalid sheet row for ${row.account}`);
}
const filter = (process.env.ACCOUNT_FILTER || '').split(',').map(s => s.trim()).filter(Boolean);
for (const id of filter) if (!ids.has(id)) throw Error(`Unknown account ${id}`);
const selected = filter.length ? rows.filter(row => filter.includes(row.account)) : rows;
const eligible = selected.filter(row => row.credential_available);
const unavailable = selected.filter(row => !row.credential_available);
console.error(JSON.stringify({ event: 'roster', selected: selected.length, eligible: eligible.length,
  unavailable: unavailable.map(({ account, sheet_row }) => ({ account, sheet_row })) }));
console.log(`account_matrix=${JSON.stringify({ include: eligible })}`);
console.log(`account_count=${eligible.length}`);
