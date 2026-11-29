import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { twoMerchantEngine } from './harness.ts';
import { CLASSIFICATION, REVIEWED_VENDURE_VERSION } from './classification.ts';

const e = twoMerchantEngine(__filename);
before(async () => { await e.start(); });
after(async () => { await e.stop(); });

test('the engine runs the Vendure version the isolation classification was reviewed for', () => {
  const v = createRequire(__filename)('@vendure/core/package.json').version;
  assert.equal(v, REVIEWED_VENDURE_VERSION, `Vendure is ${v} but isolation was reviewed on ${REVIEWED_VENDURE_VERSION}. Re-run the whole isolation suite, review every new table and operation, then bump REVIEWED_VENDURE_VERSION and the readiness report.`);
});

test('every table in the database is classified, and every classified table exists', async () => {
  const tables: string[] = (await e.raw().query(`select table_name n from information_schema.tables where table_schema = 'public'`)).map((r: any) => r.n as string).sort();
  const known = Object.keys(CLASSIFICATION).sort();
  assert.deepEqual(tables.filter((t: string) => !known.includes(t)), [], 'tables with no isolation classification: decide how each is kept apart per merchant, then add it to classification.ts');
  assert.deepEqual(known.filter(t => !tables.includes(t)), [], 'classified tables that no longer exist');
});

test('every table that links rows to a channel is classified as a link, and every channel-owned entity has one (or a channel column)', async () => {
  const links = (await e.raw().query(`select table_name n from information_schema.tables where table_schema = 'public' and table_name like '%\\_channels\\_channel'`)).map((r: any) => r.n as string);
  for (const t of links) assert.equal(CLASSIFICATION[t]?.scope, 'link', `${t} must be classified as a link`);
  const cols = (await e.raw().query(`select table_name n from information_schema.columns where table_schema = 'public' and column_name = 'channelId'`)).map((r: any) => r.n as string);
  for (const t of cols) assert.ok(['channel', 'link'].includes(CLASSIFICATION[t]?.scope as string), `${t} has a channelId column so it must be channel-owned or a link, not ${CLASSIFICATION[t]?.scope}`);
  for (const [t, c] of Object.entries(CLASSIFICATION)) if (c.scope === 'channel' && !t.startsWith('oss_') && !['product_variant_price', 'session', 'search_index_item'].includes(t)) assert.ok(links.includes(`${t}_channels_channel`), `${t} is channel-owned but has no ${t}_channels_channel link table`);
});
