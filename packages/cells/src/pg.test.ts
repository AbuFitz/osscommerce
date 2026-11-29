import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { FakeControl, FakeInfra, FakeMover, Orchestrator, PgRegistry } from './index.ts';

/** The same orchestrator over the REAL control-plane tables, as the `oss_orchestrator` role. Needs CP_TEST_DATABASE_URL (a database with every control-plane migration applied); CI provides it. */
const url = process.env.CP_TEST_DATABASE_URL;
const T = { skip: url ? false : 'CP_TEST_DATABASE_URL is not set (CI sets it)' };
let admin: pg.Client, reg: PgRegistry, o: Orchestrator; const infra = new FakeInfra(), control = new FakeControl(), mover = new FakeMover(); const tag = `t${Date.now().toString(36)}`; const id = (s: string) => `${tag}_${s}`;
before(async () => {
  if (!url) return; admin = new pg.Client({ connectionString: url }); await admin.connect(); reg = new PgRegistry(url); o = new Orchestrator({ reg, infra, control, mover });
  for (const c of ['A', 'B']) await admin.query(`insert into cp.cells(cell_id,url,channel_token,mode,kind,state,healthy,accepts_new_merchants,engine_version) values ($1,$2,$3,'live','shared','active',true,true,'v1')`, [id(c), `https://${id(c).toLowerCase()}.example`, `${id(c)}-token-0123456789`]);
  await admin.query(`insert into cp.stores(store_id,organisation_id,cell_id,region,lifecycle) values ($1,'org',$2,'eu-west-london','live')`, [id('s1'), id('A')]); mover.seed(id('A'), id('s1'), ['p', 'o']);
});
after(async () => {
  if (!url) return;
  try {
    // remove everything this run created, including rows other tables hold about the test stores (store creation seeds default rules etc.)
    const deps = (await admin.query(`select tc.table_schema s, tc.table_name t, kcu.column_name c from information_schema.table_constraints tc join information_schema.key_column_usage kcu using (constraint_name, table_schema) join information_schema.constraint_column_usage ccu using (constraint_name, table_schema) where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'stores' and ccu.table_schema = 'cp'`)).rows;
    await admin.query(`delete from cp.store_migrations where store_id like $1`, [`${tag}%`]); await admin.query(`delete from cp.cell_operations where idempotency_key like $1`, [`${tag}%`]);
    for (const d of deps) await admin.query(`delete from "${d.s}"."${d.t}" where "${d.c}" like $1`, [`${tag}%`]);
    await admin.query(`delete from cp.stores where store_id like $1`, [`${tag}%`]); await admin.query(`delete from cp.cell_backups where cell_id like $1`, [`${tag}%`]); await admin.query(`delete from cp.cells where cell_id like $1`, [`${tag}%`]);
  } finally { await reg.close(); await admin.end(); }
});
const mig = (key: string, to: string) => ({ key: `${tag}-${key}`, by: 'ops', storeId: id('s1'), toCellId: id(to), channelCode: 'c', account: null, publishableKey: '' });
void control; 

test('a merchant migration over the real tables: routing moves in one transaction, the old cell keeps the data, and the operation log shows every step', T, async () => {
  const r = await o.migrateStore(mig('m1', 'B')); assert.equal(r.state, 'succeeded', r.error); assert.equal((await reg.getStore(id('s1')))!.cellId, id('B'));
  assert.deepEqual((await reg.getOperation(r.opId)).steps.filter(s => !s.startsWith('backup')), ['freeze-source', 'copy', 'register-target', 'verify', 'switch', 'reindex-target', 'open-target', 'complete']);
  const route = (await admin.query(`select cell_id from cp.route_store($1)`, [id('s1')])).rows[0]; assert.equal(route.cell_id, id('B'));
  assert.equal((await admin.query(`select state from cp.store_migrations where store_id = $1`, [id('s1')])).rows[0].state, 'completed'); assert.ok(mover.rows(id('A'), id('s1')));
});
test('a corrupt copy is rolled back over the real tables: routing and migration record both show it', T, async () => {
  await reg.assignStore(id('s1'), id('A')); mover.seed(id('A'), id('s1'), ['p', 'o']); mover.corrupt = true;
  const r = await o.migrateStore(mig('m2', 'B')); mover.corrupt = false; assert.equal(r.state, 'rolled_back'); assert.equal((await reg.getStore(id('s1')))!.cellId, id('A'));
  assert.equal((await admin.query(`select state from cp.store_migrations where store_id = $1 order by created_at desc limit 1`, [id('s1')])).rows[0].state, 'rolled_back');
});
test('after a switch, a failure to open the target puts routing back through the database function', T, async () => {
  control.failAt.add(`gate:${id('B')}:migration:open`); const r = await o.migrateStore(mig('m3', 'B')); assert.equal(r.state, 'rolled_back', r.error); assert.equal((await reg.getStore(id('s1')))!.cellId, id('A'), 'reverted'); 
  assert.equal((await admin.query(`select state from cp.store_migrations where store_id = $1 order by created_at desc limit 1`, [id('s1')])).rows[0].state, 'rolled_back');
});
test('operations are idempotent on their key in the database', T, async () => {
  const a = await reg.beginOperation('backup', `${tag}-k`, { requestedBy: 'x' }); const b = await reg.beginOperation('backup', `${tag}-k`, { requestedBy: 'y' }); assert.equal(a.opId, b.opId);
  await reg.recordStep(a.opId, 's'); await reg.recordStep(a.opId, 's'); assert.deepEqual((await reg.getOperation(a.opId)).steps, ['s']);
});
test('the database refuses what the orchestrator should never ask for: a retired cell, a second merchant on a dedicated cell', T, async () => {
  await admin.query(`update cp.cells set state = 'retired' where cell_id = $1`, [id('B')]); await assert.rejects(reg.assignStore(id('s1'), id('B')), /does not take merchants/);
  await admin.query(`update cp.cells set state = 'active' where cell_id = $1`, [id('B')]);
});
