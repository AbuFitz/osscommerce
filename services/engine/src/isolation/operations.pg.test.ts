import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { twoMerchantEngine, type Who } from './harness.ts';
import { sign } from '../cell/outbox.ts';

/** What orchestration relies on inside a cell: per-merchant protection, usage reporting, and the freeze that makes a migration safe. Real PostgreSQL, two merchants, tight limits. */
const e = twoMerchantEngine(__filename, { limits: { maxConcurrent: 3, ratePerSecond: 8 } }); const { m, shop } = e;
const q = `query{ products{ items{ name } } }`;
before(async () => { await e.start(); for (const k of ['A', 'B'] as const) assert.equal((await e.A.addProduct(m[k].x, { title: `Op mug ${k}`, priceMinor: 1000, sku: `OP-${k}`, status: 'published', onHand: 50 })).ok, true); });
after(async () => { await e.stop(); });
const control = async (path: string, body: object, signed = true) => { const raw = JSON.stringify(body); const r = await fetch(`${e.BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signed ? { 'oss-signature': sign(e.CONTROL, raw) } : {}) }, body: raw }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };
const gate = (k: Who, source: string, allowed: boolean) => control('/control/checkout', { storeId: m[k].storeId, allowed, reason: allowed ? undefined : source, sequence: Date.now() + Math.floor(Math.random() * 1000) + (allowed ? 5000 : 0), source });
const status = async (k: Who) => (await fetch(e.SHOP_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].token }, body: JSON.stringify({ query: q }) })).status;

test('a flood from one merchant is throttled to that merchant\'s allowance while the other merchant is served normally', async () => {
  const flood = Promise.all(Array.from({ length: 60 }, () => status('A')));
  await new Promise(r => setTimeout(r, 20)); const during = await Promise.all(Array.from({ length: 3 }, () => status('B')));      // B asks politely while A is hammering
  const a = await flood; const throttled = a.filter(s => s === 429 || s === 503).length;
  assert.ok(throttled >= 30, `A was throttled (${throttled} of 60)`); assert.ok(a.some(s => s === 200), 'A still got some service within its allowance'); assert.deepEqual(during, [200, 200, 200], 'B was served throughout');
  await new Promise(r => setTimeout(r, 1200)); assert.equal(await status('A'), 200, 'A recovers once the burst is over');
});

test('usage per merchant is reported through the signed metrics route, and reading it resets the window', async () => {
  await control('/control/metrics', {}).catch(() => null);                                       // clear the window from the previous test
  for (let i = 0; i < 4; i++) await status('B'); await new Promise(r => setTimeout(r, 300));
  const unsigned = await control('/control/metrics', {}, false); assert.equal(unsigned.status, 401);
  const r = await control('/control/metrics', {}); assert.equal(r.status, 200); const bRow = r.json.merchants.find((x: any) => x.storeId === m.B.storeId); assert.ok(bRow && bRow.requests >= 4, JSON.stringify(r.json.merchants)); assert.ok(!r.json.merchants.some((x: any) => x.storeId === 'unknown'));
  assert.ok(r.json.process.memoryBytes > 0 && typeof r.json.latencyP95Ms === 'number' && typeof r.json.errorRate === 'number');
  const again = await control('/control/metrics', {}); assert.ok(!again.json.merchants.some((x: any) => x.storeId === m.B.storeId && x.requests >= 4), 'the window was reset by the read');
});

test('while a merchant is being migrated it is read-only on both APIs, others are unaffected, the operator is not locked out, and reopening restores everything', async () => {
  await new Promise(r => setTimeout(r, 1100));
  const addItem = async (k: Who) => { const v = (await shop(k, `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id; return shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v }); };
  assert.equal((await gate('B', 'migration', false)).status, 200);
  const frozenAdd = await addItem('B'); assert.ok(frozenAdd.errors?.length, 'B\'s basket cannot change while it is being moved'); assert.equal((await shop('B', q)).data.products.items.length, 1, 'but B can still be browsed');
  assert.ok((await addItem('A')).data?.addItemToOrder, 'A is unaffected'); const staff = await m.B.x(`mutation($i:UpdateProductInput!){ updateProduct(input:$i){ id } }`, { i: { id: (await m.B.x(`query{ products{ items{ id } } }`)).products.items[0].id, enabled: true } }).then(() => 'ok', (x: Error) => x.message); assert.notEqual(staff, 'ok', 'B\'s staff cannot edit while it is being moved');
  assert.ok((await m.B.x(`query{ products{ items{ id } } }`)).products.items.length === 1, 'staff can still look');
  // the platform operator is not frozen out of a store that is being moved (the migration itself needs to write to it)
  const pid = (await m.B.x(`query{ products{ items{ id } } }`)).products.items[0].id; const opEdit = await e.adminRaw(m.B.token, e.operatorBearer(), `mutation($i:UpdateProductInput!){ updateProduct(input:$i){ id } }`, { i: { id: pid, enabled: true } }); assert.ok(!opEdit.errors?.length, `operator write during a migration: ${JSON.stringify(opEdit.errors)}`);
  assert.equal((await gate('B', 'migration', true)).status, 200); await new Promise(r => setTimeout(r, 1100)); assert.ok((await addItem('B')).data?.addItemToOrder, 'writes work again once the migration gate reopens');
});

test('a merchant that has not connected Stripe yet can still be paused, frozen and reopened (store state does not depend on payments being set up)', async () => {
  assert.equal((await control('/control/merchant', { storeId: m.A.storeId, channelCode: m.A.channelCode, account: null, publishableKey: '' })).status, 200);      // account removed: payments are not set up
  assert.equal((await gate('A', 'migration', false)).status, 200, 'the freeze reaches a merchant with no connected account'); assert.equal((await gate('A', 'migration', true)).status, 200);
  assert.equal((await control('/control/checkout', { storeId: 'store_nobody', allowed: false, sequence: Date.now(), source: 'merchant' })).status, 404, 'an unknown store is still refused');
  assert.equal((await control('/control/merchant', { storeId: m.A.storeId, channelCode: m.A.channelCode, account: m.A.account, publishableKey: `pk_${'A'}` })).status, 200);
});

test('suspension and the merchant\'s own pause close checkout but do not freeze editing: they are different things from a migration', async () => {
  for (const source of ['platform', 'merchant']) {
    assert.equal((await gate('A', source, false)).status, 200); await new Promise(r => setTimeout(r, 1100));
    const v = (await shop('A', `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id; assert.ok((await shop('A', `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v })).data?.addItemToOrder, `${source}: the basket still works`);
    const checkout = await shop('A', `mutation{ createPaymentSession{ clientSecret } }`); assert.ok(checkout.errors?.length, `${source}: checkout itself is closed`);
    assert.equal((await gate('A', source, true)).status, 200);
  }
});
