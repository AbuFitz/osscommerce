import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessCell, limitOf, placeMerchant, noisyNeighbours } from './index.ts';
import { cell, profile, sample } from './fixtures.ts';

test('a cell with no measured profile or no measurements is "unmeasured", never "ok"', () => {
  assert.equal(assessCell(cell('a'), [sample()], null).status, 'unmeasured'); assert.equal(assessCell(cell('a'), [], profile()).status, 'unmeasured');
});
test('limits are the measured saturation point less the safety margin; warn is one more margin below', () => {
  const p = profile(); assert.equal(limitOf(p, 'cpu'), 0.8);
  assert.equal(assessCell(cell('a'), [sample({ cpu: 0.5 })], p).status, 'ok'); assert.equal(assessCell(cell('a'), [sample({ cpu: 0.65 })], p).status, 'warn'); assert.equal(assessCell(cell('a'), [sample({ cpu: 0.8 })], p).status, 'saturated');
});
test('the worst recent sample counts: a quiet moment cannot hide saturation', () => {
  assert.equal(assessCell(cell('a'), [sample({ cpu: 0.9 }), sample({ cpu: 0.1 })], profile()).status, 'saturated');
});
test('headroom reports which resource binds', () => { const a = assessCell(cell('a'), [sample({ db_connections: 70 })], profile()); assert.equal(a.binding, 'db_connections'); assert.ok(a.headroom.db_connections! < a.headroom.cpu!); });

const base = { profiles: [profile()], merchantClass: 'normal' as const };
test('placement picks the open, measured cell with the most headroom, and says why others were passed over', () => {
  const d = placeMerchant({ ...base, cells: [cell('a'), cell('b'), cell('c'), cell('d', { acceptsNewMerchants: false }), cell('e', { state: 'draining' }), cell('f', { healthy: false }), cell('g', { kind: 'dedicated' }), cell('h', { region: 'eu-west-ireland' })], region: 'eu-west-london',
    samples: { a: [sample({ cpu: 0.5 })], b: [sample({ cpu: 0.2 })], c: [sample({ cpu: 0.7 })], d: [sample()], e: [sample()], f: [sample()], g: [sample()], h: [sample()] } });
  assert.equal(d.action, 'place'); if (d.action !== 'place') return; assert.equal(d.cellId, 'b'); const why = Object.fromEntries(d.considered.map(c => [c.cellId, c.reason]));
  assert.match(why.c, /warn/); assert.match(why.d, /closed/); assert.match(why.e, /draining/); assert.match(why.f, /unhealthy/); assert.match(why.g, /dedicated/); assert.match(why.h, /region/);
});
test('a cell is passed over if adding one merchant of the measured cost would cross a limit', () => {
  const d = placeMerchant({ ...base, merchantClass: 'peak', cells: [cell('a')], samples: { a: [sample({ db_connections: 55 })] } });   // limit 80; 55 + 4 is fine, 55+... use a tighter fixture below
  assert.equal(d.action, 'place');
  const tight = placeMerchant({ ...base, merchantClass: 'peak', cells: [cell('a')], samples: { a: [sample({ db_connections: 50, cpu: 0.55 })] } });
  assert.equal(tight.action, 'place');
  const over = placeMerchant({ profiles: [profile({ perMerchant: { idle: {}, normal: {}, peak: { db_connections: 40 } } })], merchantClass: 'peak', cells: [cell('a')], samples: { a: [sample({ db_connections: 50 })] } });
  assert.equal(over.action, 'provision_shared'); if (over.action === 'provision_shared') assert.match(over.considered[0].reason, /would exceed a limit: db_connections/);
});
test('an unmeasured cell takes nobody unless explicitly allowed (development only); with nothing measured the answer is to provision', () => {
  const cells = [cell('a', { engineVersion: 'unprofiled' })]; const samples = { a: [sample()] };
  const refuse = placeMerchant({ ...base, cells, samples }); assert.equal(refuse.action, 'provision_shared'); if (refuse.action === 'provision_shared') assert.match(refuse.considered[0].reason, /unmeasured/);
  assert.equal(placeMerchant({ ...base, cells, samples, allowUnmeasured: true }).action, 'place');
});
test('an exceptional merchant gets a dedicated cell and the reason is carried', () => { const d = placeMerchant({ ...base, cells: [cell('a')], samples: {}, dedicatedReason: 'sustained 10x peak' }); assert.deepEqual(d, { action: 'provision_dedicated', reason: 'sustained 10x peak' }); });
test('placement is repeatable: equal headroom breaks on cell id', () => { const s = { a: [sample()], b: [sample()] }; for (let i = 0; i < 5; i++) assert.equal((placeMerchant({ ...base, cells: [cell('b'), cell('a')], samples: s }) as any).cellId, 'a'); });
test('there is no merchant count anywhere: a cell with 10,000 merchants but headroom still takes one', () => { assert.equal(placeMerchant({ ...base, cells: [cell('a')], samples: { a: [sample({ activeMerchants: 10_000 })] } }).action, 'place'); });

const u = (storeId: string, requests: number, dbMs = 0) => ({ storeId, at: new Date(), requests, dbMs, errors: 0, throttled: 0 });
test('noisy neighbours are judged against the measured peak: throttle while healthy, move when the cell is short, propose dedicated when sustained', () => {
  const p = profile(); const c = cell('a'); const quiet = [sample()]; const hot = [sample({ cpu: 0.7 })];       // peak is 20 req/s over a 60s window = 1200
  assert.deepEqual(noisyNeighbours(c, p, quiet, [[u('x', 1000), u('y', 1300)]], 60, 3).map(a => [a.storeId, a.action]), [['y', 'throttle']]);
  assert.deepEqual(noisyNeighbours(c, p, hot, [[u('y', 1300)]], 60, 3).map(a => a.action), ['move']);
  assert.deepEqual(noisyNeighbours(c, p, quiet, [[u('y', 1300)], [u('y', 1400)], [u('y', 1500)]], 60, 3).map(a => a.action), ['dedicated_candidate']);
  assert.deepEqual(noisyNeighbours(c, null, quiet, [[u('y', 99999)]], 60, 3), [], 'without a measured peak nothing is called exceptional');
});
