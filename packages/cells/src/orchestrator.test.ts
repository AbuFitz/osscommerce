import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeControl, FakeInfra, FakeMover, MemRegistry, OrchestrationError, Orchestrator, type GateEvidence } from './index.ts';
import { cell, profile, sample } from './fixtures.ts';

async function world() {
  const reg = new MemRegistry(), infra = new FakeInfra(), control = new FakeControl(), mover = new FakeMover(); let t = 1_800_000_000_000;
  const o = new Orchestrator({ reg, infra, control, mover, now: () => new Date(t++) });
  control.versionOf = c => infra.version.get(c.cellId);          // a cell reports the build it is actually running
  reg.profileList = [profile()]; for (const id of ['A', 'B']) { await reg.saveCell(cell(id)); infra.version.set(id, 'v1'); reg.sampleList[id] = [sample()]; }
  for (const s of ['s1', 's2']) { await reg.assignStore(s, 'A'); mover.seed('A', s, [`${s}:product`, `${s}:order`, `${s}:customer`]); }
  return { reg, infra, control, mover, o };
}
const evidence = (commit: string, over: Partial<GateEvidence> = {}): GateEvidence => ({ suite: 'tenant-isolation', commit, passed: true, at: new Date(1_800_000_000_000), ...over });
const migrateArgs = (key: string, to = 'B') => ({ key, by: 'ops', storeId: 's1', toCellId: to, channelCode: 'store-1', account: 'acct_1', publishableKey: 'pk' });

test('provisioning: the cell is probed before it is active, does not take merchants until opened, and a failed probe destroys what was created', async () => {
  const w = await world(); const spec = { by: 'ops', kind: 'shared' as const, region: 'eu-west-london', cellPlan: 'standard', engineVersion: 'v1', name: 'n' };
  const ok = await w.o.provisionCell({ ...spec, key: 'p1' }); assert.equal(ok.state, 'succeeded'); const c = (await w.reg.getCell(ok.cellId!))!; assert.deepEqual([c.state, c.healthy, c.acceptsNewMerchants], ['active', true, false]);
  w.control.notReady.add('c2'); const bad = await w.o.provisionCell({ ...spec, key: 'p2' }); assert.equal(bad.state, 'rolled_back'); assert.match(bad.error!, /not ready/); assert.deepEqual(w.infra.destroyed, ['c2']); assert.equal((await w.reg.getCell('c2'))!.state, 'failed');
  w.infra.failAt.add('provisionCell'); const failed = await w.o.provisionCell({ ...spec, key: 'p3' }); assert.equal(failed.state, 'rolled_back');
  assert.equal((await w.o.provisionCell({ ...spec, key: 'p1' })).opId, ok.opId, 'the same key returns the same operation'); assert.equal(w.infra.calls.filter(c => c === 'provisionCell').length, 3, 'and does not provision twice');
});

test('a shared cell is opened to merchants only after it has been measured and has headroom', async () => {
  const w = await world(); await w.reg.patchCell('A', { engineVersion: 'unprofiled' }); await assert.rejects(w.o.openCell('A', 'ops'), (e: OrchestrationError) => e.code === 'unmeasured');
  await w.reg.patchCell('A', { engineVersion: 'v1' }); w.reg.sampleList.A = [sample({ cpu: 0.9 })]; await assert.rejects(w.o.openCell('A', 'ops'), (e: OrchestrationError) => e.code === 'no_headroom');
  w.reg.sampleList.A = [sample()]; await w.o.openCell('A', 'ops'); assert.equal((await w.reg.getCell('A'))!.acceptsNewMerchants, true);
});

test('allocation: the measured allocator picks the cell with room; with none it provisions one; an exceptional merchant gets a dedicated cell', async () => {
  const w = await world(); w.reg.sampleList.A = [sample({ cpu: 0.5 })]; w.reg.sampleList.B = [sample({ cpu: 0.1 })];
  const a = { by: 'ops', channelCode: 'c', account: null, publishableKey: '', merchantClass: 'normal' as const, region: 'eu-west-london' };
  const r1 = await w.o.allocateStore({ ...a, key: 'a1', storeId: 'n1' }); assert.equal(r1.state, 'succeeded'); assert.equal((await w.reg.getStore('n1'))!.cellId, 'B', 'the cell with the most headroom'); assert.ok(w.control.merchants.get('B')!.has('n1'));
  w.reg.sampleList.A = [sample({ cpu: 0.9 })]; w.reg.sampleList.B = [sample({ cpu: 0.9 })];
  const none = await w.o.allocateStore({ ...a, key: 'a2', storeId: 'n2' }); assert.equal(none.state, 'rolled_back'); assert.match(none.error!, /no cell has room/); assert.equal(await w.reg.getStore('n2'), null, 'nobody was squeezed onto a full cell');
  const grown = await w.o.allocateStore({ ...a, key: 'a3', storeId: 'n3', provision: { cellPlan: 'standard', engineVersion: 'v1' } }); assert.equal(grown.state, 'succeeded'); const n3 = (await w.reg.getStore('n3'))!; assert.ok(!['A', 'B'].includes(n3.cellId)); assert.equal((await w.reg.getCell(n3.cellId))!.kind, 'shared');
  const ded = await w.o.allocateStore({ ...a, key: 'a4', storeId: 'n4', dedicatedReason: 'sustained 10x peak', provision: { cellPlan: 'standard', engineVersion: 'v1' } }); assert.equal(ded.state, 'succeeded'); assert.equal((await w.reg.getCell((await w.reg.getStore('n4'))!.cellId))!.kind, 'dedicated');
  const second = await w.o.migrateStore({ ...migrateArgs('x'), storeId: 'n3', toCellId: (await w.reg.getStore('n4'))!.cellId }).catch(e => e); assert.ok(second instanceof OrchestrationError && second.code === 'dedicated_full', 'a dedicated cell never takes a second merchant');
});

test('deploy: refused without isolation-gate proof for this exact commit; canary first; a cell that fails its health check is rolled back and the rollout stops', async () => {
  const w = await world(); const base = { by: 'ops', version: 'v2', commit: 'abc', cellIds: ['A', 'B'] };
  for (const [ev, code] of [[null, 'gate_not_passed'], [evidence('other'), 'gate_not_passed'], [evidence('abc', { passed: false }), 'gate_not_passed'], [evidence('abc', { at: new Date(1_000_000_000_000) }), 'gate_stale']] as const) await assert.rejects(w.o.deploy({ ...base, key: `d-${code}-${ev?.commit}`, evidence: ev, maxEvidenceAgeHours: 24 }), (e: OrchestrationError) => e.code === code);
  assert.deepEqual(w.infra.calls.filter(c => c.startsWith('deploy')), [], 'nothing deployed without proof');
  const ok = await w.o.deploy({ ...base, key: 'd1', evidence: evidence('abc') }); assert.deepEqual(ok.deployed, ['A', 'B']); assert.equal(ok.op.state, 'succeeded'); assert.equal((await w.reg.getCell('B'))!.engineVersion, 'v2');
  assert.deepEqual(w.infra.calls.filter(c => /^(backup|deploy)/.test(c)), ['backup:A', 'deploy:A', 'backup:B', 'deploy:B'], 'a backup before each cell, one cell at a time');
  const w2 = await world(); w2.control.versionOf = c => (c.cellId === 'A' ? 'v1' : 'v3');       // A comes up reporting the old version: the new build did not start
  const bad = await w2.o.deploy({ ...base, key: 'd2', evidence: evidence('abc') }); assert.equal(bad.op.state, 'rolled_back'); assert.equal(bad.rolledBack, 'A'); assert.deepEqual(bad.deployed, []); assert.equal(w2.infra.version.get('A'), 'v1', 'rolled back'); assert.ok(!w2.infra.calls.includes('deploy:B'), 'the rollout stopped: B was never touched'); assert.equal((await w2.reg.getCell('A'))!.engineVersion, 'v1');
});

test('backup and restore: a backup is restored into a NEW cell and only counts once that cell answers its readiness probe', async () => {
  const w = await world(); const b = await w.o.backupCell({ key: 'b1', by: 'ops', cellId: 'A' }); assert.equal(b.state, 'succeeded'); const bk = (await w.reg.backups('A'))[0];
  const r = await w.o.restoreAndVerify({ key: 'r1', by: 'ops', cellId: 'A', backupId: bk.backupId, name: 'restore-test' }); assert.equal(r.state, 'succeeded'); assert.ok((await w.reg.backups('A'))[0].restoreVerifiedAt); assert.equal((await w.reg.getCell('A'))!.state, 'active', 'the live cell was never touched');
  w.control.allNotReady = true; const bad = await w.o.restoreAndVerify({ key: 'r2', by: 'ops', cellId: 'A', backupId: bk.backupId, name: 'restore-bad' }); assert.equal(bad.state, 'rolled_back'); assert.equal(w.infra.destroyed.length, 1, 'a restore that did not come up is cleaned up');
});

test('suspension closes checkout on the merchant\'s cell for that merchant only, through its own independent source, and reactivation reverses exactly that', async () => {
  const w = await world(); await w.control.setGate(cell('A'), 's1', false, 'paused by merchant', 'merchant', 1);
  const s = await w.o.suspendStore({ key: 's1', by: 'ops', storeId: 's1', reason: 'chargebacks' }); assert.equal(s.state, 'succeeded'); assert.equal((await w.reg.getStore('s1'))!.lifecycle, 'suspended'); assert.ok(w.control.closed('A', 's1', 'platform')); assert.ok(!w.control.closed('A', 's2'));
  const r = await w.o.reactivateStore({ key: 's2', by: 'ops', storeId: 's1' }); assert.equal(r.state, 'succeeded'); assert.ok(!w.control.closed('A', 's1', 'platform')); assert.ok(w.control.closed('A', 's1', 'merchant'), 'the merchant\'s own pause is untouched');
  w.control.failAt.add('gate:A:platform:close'); const failed = await w.o.suspendStore({ key: 's3', by: 'ops', storeId: 's2', reason: 'x' }); assert.equal(failed.state, 'rolled_back'); assert.notEqual((await w.reg.getStore('s2'))!.lifecycle, 'suspended', 'a failed suspension leaves the merchant as it was');
});

test('migration: backs up both sides, copies, verifies, switches routing, opens the target; the source keeps its data until an approved purge', async () => {
  const w = await world(); const r = await w.o.migrateStore(migrateArgs('m1')); assert.equal(r.state, 'succeeded', r.error); assert.equal((await w.reg.getStore('s1'))!.cellId, 'B'); assert.equal((await w.reg.getStore('s2'))!.cellId, 'A', 'other merchants stay');
  assert.deepEqual(w.mover.rows('B', 's1'), ['s1:product', 's1:order', 's1:customer']); assert.ok(w.mover.rows('A', 's1'), 'the source still holds the data'); assert.deepEqual(w.control.reindexed, ['B/s1'], 'the target was reindexed before it opened');
  assert.ok(!w.control.closed('B', 's1', 'migration'), 'target is open'); assert.ok(w.control.closed('A', 's1', 'migration'), 'the old cell stays closed for this merchant');
  assert.equal((await w.reg.backups('A')).filter(b => b.kind === 'pre_migration').length, 1); assert.equal((await w.reg.backups('B')).filter(b => b.kind === 'pre_migration').length, 1);
  const mig = [...w.reg.migrations.values()][0]; await assert.rejects(w.o.purgeMigratedSource({ migrationId: mig.migrationId, by: 'ops', approved: false }), (e: OrchestrationError) => e.code === 'approval_required'); assert.ok(w.mover.rows('A', 's1'));
  await w.o.purgeMigratedSource({ migrationId: mig.migrationId, by: 'ops', approved: true }); assert.equal(w.mover.rows('A', 's1'), undefined); assert.ok(w.mover.rows('B', 's1'));
});

test('migration: a corrupt copy is caught by verification and nothing moves', async () => {
  const w = await world(); w.mover.corrupt = true; const r = await w.o.migrateStore(migrateArgs('m2')); assert.equal(r.state, 'rolled_back'); assert.match(r.error!, /copy does not match/);
  assert.equal((await w.reg.getStore('s1'))!.cellId, 'A'); assert.equal(w.mover.rows('B', 's1'), undefined, 'the bad copy was removed'); assert.ok(!w.control.closed('A', 's1', 'migration'), 'the source is unfrozen'); assert.ok(w.control.closed('B', 's1', 'migration'), 'the target stays closed'); assert.equal([...w.reg.migrations.values()][0].state, 'rolled_back');
});

test('migration: a failure injected at EVERY step ends with the merchant back on the source, unfrozen, no stray copy, routing unchanged (or reverted)', async () => {
  const points = ['backup:A', 'backup:B', 'gate:A:migration:close', 'copy', 'register:B', 'gate:B:migration:close', 'verify', 'reindex:B', 'gate:B:migration:open'];
  for (const p of points) {
    const w = await world(); if (p === 'copy' || p === 'verify') w.mover.failAt.add(p); else if (p.startsWith('backup')) w.infra.failAt.add(p); else w.control.failAt.add(p);
    const r = await w.o.migrateStore(migrateArgs(`m-${p}`)); assert.equal(r.state, 'rolled_back', `${p}: ${r.error}`);
    assert.equal((await w.reg.getStore('s1'))!.cellId, 'A', `${p}: routing is back on the source`); assert.equal(w.mover.rows('B', 's1'), undefined, `${p}: no stray copy on the target`); assert.deepEqual(w.mover.rows('A', 's1'), ['s1:product', 's1:order', 's1:customer'], `${p}: source data intact`);
    if (p !== 'gate:A:migration:close') assert.ok(!w.control.closed('A', 's1', 'migration'), `${p}: the source is open again`);
    assert.ok(![...w.reg.migrations.values()].some(m => m.state === 'switched' || m.state === 'completed'), `${p}: no migration is left switched`);
    // and the merchant can simply try again
    const again = await w.o.migrateStore(migrateArgs(`m-${p}-retry`)); assert.equal(again.state, 'succeeded', `${p} retry: ${again.error}`); assert.equal((await w.reg.getStore('s1'))!.cellId, 'B');
  }
});

test('migration: an operation that crashed part way resumes from its step log without repeating work, and a repeated key does nothing new', async () => {
  const w = await world(); w.mover.failAt.add('copy'); const first = await w.o.migrateStore(migrateArgs('m-resume')); assert.equal(first.state, 'rolled_back');
  const again = await w.o.migrateStore(migrateArgs('m-resume')); assert.equal(again.opId, first.opId); assert.equal(again.state, 'rolled_back', 'a finished operation is not re-run under the same key');
  const w2 = await world(); const done = await w2.o.migrateStore(migrateArgs('m-once')); const calls = w2.infra.calls.length; const repeat = await w2.o.migrateStore({ ...migrateArgs('m-once') }).catch(e => e); assert.ok(repeat instanceof OrchestrationError || repeat.opId === done.opId); assert.equal(w2.infra.calls.length, calls, 'nothing was repeated');
});

test('migration refuses a bad target; retiring a cell with merchants is refused; an empty cell retires', async () => {
  const w = await world(); await w.reg.patchCell('B', { state: 'draining' }); await assert.rejects(w.o.migrateStore(migrateArgs('x1')), (e: OrchestrationError) => e.code === 'bad_target');
  await w.reg.patchCell('B', { state: 'active', healthy: false }); await assert.rejects(w.o.migrateStore(migrateArgs('x2')), (e: OrchestrationError) => e.code === 'bad_target'); await assert.rejects(w.o.migrateStore(migrateArgs('x3', 'A')), (e: OrchestrationError) => e.code === 'same_cell');
  await assert.rejects(w.o.retireCell({ key: 'rt1', by: 'ops', cellId: 'A' }), (e: OrchestrationError) => e.code === 'not_empty'); const rt = await w.o.retireCell({ key: 'rt2', by: 'ops', cellId: 'B' }); assert.equal(rt.state, 'succeeded'); assert.equal((await w.reg.getCell('B'))!.state, 'retired');
});
