import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import pg from 'pg';
import { applyIdRange, checkIdRange, rangeOf, assertRangeFits, MAX_ID } from './id-range.ts';

/** Needs a database with the engine schema (the harness leaves one: e2e_harness_ts). Builds throw-away schema-only copies. */
const URL = (db: string) => `postgres://postgres@${process.env.TEST_PG_HOST ?? '127.0.0.1'}:${process.env.TEST_PG_PORT ?? 5544}/${db}`; const HOST = `-h ${process.env.TEST_PG_HOST ?? '127.0.0.1'} -p ${process.env.TEST_PG_PORT ?? 5544} -U postgres`;
const names = ['idr_a', 'idr_b']; let admin: pg.Client; const dbs: pg.Client[] = [];
before(async () => {
  admin = new pg.Client({ connectionString: URL('postgres') }); await admin.connect();
  for (const n of names) { await admin.query(`drop database if exists ${n}`); await admin.query(`create database ${n}`); execSync(`pg_dump ${HOST} --schema-only e2e_harness_ts | psql ${HOST} -q -d ${n}`, { stdio: 'ignore' }); const c = new pg.Client({ connectionString: URL(n) }); await c.connect(); dbs.push(c); }
});
after(async () => { for (const c of dbs) await c.end(); for (const n of names) await admin.query(`drop database if exists ${n}`); await admin.end(); });

test('ranges are disjoint per cell and must fit the 32-bit id space', () => {
  assert.deepEqual(rangeOf({ index: 0, size: 1000 }), { lo: 1, hi: 1000 }); assert.deepEqual(rangeOf({ index: 3, size: 1000 }), { lo: 3001, hi: 4000 });
  assert.throws(() => assertRangeFits({ index: 2000, size: 2_000_000 }), /does not fit/); assert.throws(() => assertRangeFits({ index: -1, size: 5 })); assert.doesNotThrow(() => assertRangeFits({ index: 1000, size: 2_000_000 })); assert.ok(rangeOf({ index: 1072, size: 2_000_000 }).hi <= MAX_ID);
});
test('applying a range moves every id sequence into it; ids come out inside the range and cannot leave it', async () => {
  const [a, b] = dbs; const size = 1000;
  const dry = await applyIdRange(a, { index: 1, size }, false); assert.ok(dry.sequences > 30 && !dry.conflicts.length); assert.deepEqual(await checkIdRange(a, { index: 1, size }).then(x => x.length > 0), true, 'a dry run changed nothing');
  await applyIdRange(a, { index: 1, size }, true); await applyIdRange(b, { index: 2, size }, true); assert.deepEqual(await checkIdRange(a, { index: 1, size }), []); assert.deepEqual(await checkIdRange(b, { index: 2, size }), []);
  const ins = async (c: pg.Client) => (await c.query(`insert into tag (value) values ($1) returning id`, [`t${Math.random()}`])).rows[0].id as number;
  const ida = await ins(a), idb = await ins(b); assert.ok(ida >= 1001 && ida <= 2000, `cell 1 allocated ${ida}`); assert.ok(idb >= 2001 && idb <= 3000, `cell 2 allocated ${idb}`);
  assert.notEqual(ida, idb, 'two cells can never allocate the same id, so a merchant can move between them keeping its ids');
  await assert.rejects(a.query(`select setval(pg_get_serial_sequence('tag','id'), 2001)`), /out of bounds|reached/i, 'a sequence cannot be pushed past its range');
});
test('applying the range again on a cell that already holds data does not rewind any sequence', async () => {
  const c = dbs[0]; await c.query(`delete from tag`); const a = (await c.query(`insert into tag (value) values ('first') returning id`)).rows[0].id; const b = (await c.query(`insert into tag (value) values ('second') returning id`)).rows[0].id;
  const r = await applyIdRange(c, { index: 1, size: 1000 }, true); assert.deepEqual(r.conflicts, []); const next = (await c.query(`insert into tag (value) values ('third') returning id`)).rows[0].id;
  assert.ok(next > b && next > a, `the third id (${next}) comes after the existing ones (${a}, ${b}); a re-run must not reuse ids`); await c.query(`delete from tag`);
});
test('a cell that already holds ids outside the range refuses it the first time; once configured, foreign ids from moved merchants never stop it starting or re-applying', async () => {
  const c = dbs[0]; await c.query(`delete from tag`); await c.query(`alter sequence ${(await c.query(`select pg_get_serial_sequence('tag','id') s`)).rows[0].s} as integer minvalue 1 maxvalue 2147483647 start with 1 restart with 1`);
  await c.query(`insert into tag (id, value) values (5, 'low')`); const r = await applyIdRange(c, { index: 1, size: 1000 }, true); assert.ok(r.conflicts.some(x => /tag holds ids 5\.\.5/.test(x)), r.conflicts.join(';'));
  await c.query(`delete from tag`); assert.deepEqual((await applyIdRange(c, { index: 1, size: 1000 }, true)).conflicts, []);                      // empty: it can be configured
  // a merchant arrives from the cell that owns 5001..6000: its ids are foreign to this cell's range
  await c.query(`insert into tag (id, value) values (5500, 'moved in from another cell')`);
  assert.deepEqual(await checkIdRange(c, { index: 1, size: 1000 }), [], 'the boot check passes: only sequences are checked');
  const again = await applyIdRange(c, { index: 1, size: 1000 }, true); assert.deepEqual(again.conflicts, [], 're-applying on every deploy is a no-op and does not object to the moved-in rows'); assert.equal((await c.query(`select count(*)::int n from tag where id = 5500`)).rows[0].n, 1);
  const next = (await c.query(`insert into tag (value) values ('fresh') returning id`)).rows[0].id; assert.ok(next >= 1001 && next <= 2000, `new ids still come from this cell's own range (${next})`); await c.query(`delete from tag`);
  assert.ok((await checkIdRange(dbs[1], { index: 7, size: 1000 })).length > 0, 'a cell configured with the wrong range does not pass: its sequences are in another range');
});
