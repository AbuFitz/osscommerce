import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { twoMerchantEngine, type Who } from './harness.ts';
import { copyMerchant, verifyMerchant, discardMerchant, readSchema, collect, dangling } from './mover.ts';
import { CLASSIFICATION } from './classification.ts';
import { sign } from '../cell/outbox.ts';

/**
 * Moving one merchant between two real engine databases. The source holds merchants A and B with real data (catalogue, collection, discount, a registered shopper, a paid order, a customer note, a staff invitation);
 * the target is a copy of the same platform with no merchants. A is copied across, proved identical, and then an engine is BOOTED ON THE TARGET to prove the merchant works there through the real APIs.
 */
const PGURL = (db: string) => `postgres://postgres@${process.env.TEST_PG_HOST ?? '127.0.0.1'}:${process.env.TEST_PG_PORT ?? 5544}/${db}`;
const SRC = 'e2e_harness_ts', TGT = 'mover_target';
const e = twoMerchantEngine(__filename); const { m, shop } = e;
let src: pg.Client, dst: pg.Client, admin: pg.Client;

/** Changes a row's primary key and every reference to it (foreign-key triggers are switched off for the transaction). */
async function renumber(db: pg.Client, table: string, oldId: number, newId: number) {
  const refs = (await db.query(`select cl.relname child, a.attname col from pg_constraint c join pg_class cl on cl.oid = c.conrelid join pg_class cf on cf.oid = c.confrelid join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and cf.relname = $1 and array_length(c.conkey, 1) = 1`, [table])).rows;
  await db.query('begin'); await db.query(`set local session_replication_role = replica`); await db.query(`update "${table}" set id = $2 where id = $1`, [oldId, newId]); for (const r of refs) await db.query(`update "${r.child}" set "${r.col}" = $2 where "${r.col}" = $1`, [oldId, newId]); await db.query('commit');
}
const seeded: Record<Who, { email: string; password: string; orderCode: string; productName: string }> = {} as any;

async function paidOrder(k: Who, email: string, password: string) {
  const login = await shop(k, `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename } }`, { u: email, p: password }); const t = login.token!;
  const v = (await shop(k, `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id; await shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:2){ __typename } }`, { v }, t);
  await shop(k, `mutation($i:CreateAddressInput!){ setOrderShippingAddress(input:$i){ __typename } }`, { i: { fullName: 'Move Test', streetLine1: '1 High St', city: 'Watford', postalCode: 'WD24 6SX', countryCode: 'GB' } }, t);
  const ms = (await shop(k, `query{ eligibleShippingMethods{ id } }`, undefined, t)).data.eligibleShippingMethods; await shop(k, `mutation($id:[ID!]!){ setOrderShippingMethod(shippingMethodId:$id){ __typename } }`, { id: [ms[0].id] }, t);
  const o = (await shop(k, `mutation{ transitionOrderToState(state:"ArrangingPayment"){ __typename ... on Order{ code } } }`, undefined, t)).data.transitionOrderToState; const s = (await shop(k, `mutation{ createPaymentSession{ paymentIntentId } }`, undefined, t)).data.createPaymentSession;
  e.intents.get(s.paymentIntentId)!.status = 'succeeded'; const paid = (await shop(k, `mutation($i:PaymentInput!){ addPaymentToOrder(input:$i){ __typename ... on Order{ code state } } }`, { i: { method: 'stripe-connect', metadata: { paymentIntentId: s.paymentIntentId } } }, t)).data.addPaymentToOrder; assert.equal(paid.state, 'PaymentSettled', JSON.stringify(paid)); return o.code as string;
}
before(async () => {
  admin = new pg.Client({ connectionString: PGURL('postgres') }); await admin.connect(); await e.start();
  for (const k of ['A', 'B'] as const) {
    const x = m[k].x; const productName = `Mover mug ${k}`; assert.equal((await e.A.addProduct(x, { title: productName, priceMinor: 1500, sku: `MV-${k}`, status: 'published', onHand: 30 })).ok, true);
    assert.equal((await e.A.saveCollection(x, { name: `Mugs ${k}`, kind: 'rule', contains: 'mug' })).ok, true); assert.equal((await e.A.createDiscount(x, { code: `SAVE${k}`, kind: 'percent', value: 10 })).ok, true);
    const email = `mover-${k.toLowerCase()}@example.com`, password = `Mover-shopper-pass-${k}-1`; const reg = await shop(k, `mutation($i:RegisterCustomerInput!){ registerCustomerAccount(input:$i){ __typename } }`, { i: { emailAddress: email, firstName: 'Mo', lastName: `Ver${k}`, password } }); assert.equal(reg.data.registerCustomerAccount.__typename, 'Success');
    const orderCode = await paidOrder(k, email, password); const cust = (await x(`query($e:String!){ customers(options:{ filter:{ emailAddress:{ eq:$e } } }){ items{ id } } }`, { e: email })).customers.items[0]; await x(`mutation($i:AddNoteToCustomerInput!){ addNoteToCustomer(input:$i){ id } }`, { i: { id: cust.id, note: `Note for ${k}`, isPublic: false } });
    await x(`mutation($e:String!){ inviteStaff(email:$e, firstName:"Staff", lastName:"${k}", role:"manager"){ id } }`, { e: `staff-${k.toLowerCase()}@example.com` }); seeded[k] = { email, password, orderCode, productName };
  }
  await new Promise(r => setTimeout(r, 1500)); await e.stop();                                  // idle the source so it can be used as a template
  await admin.query(`drop database if exists ${TGT}`); await admin.query(`create database ${TGT} template ${SRC}`);
  src = new pg.Client({ connectionString: PGURL(SRC) }); dst = new pg.Client({ connectionString: PGURL(TGT) }); await src.connect(); await dst.connect();
  for (const k of ['A', 'B']) await discardMerchant(dst, `store-${k.toLowerCase()}`);          // the target starts with the platform and no merchants
  // Cells allocate ids from their own ranges, so the target differs from the source in exactly the ways that matter: its default channel has a DIFFERENT id, and it has NO root collection yet (a cell makes
  // its root when its first collection is made). Both are arranged here, with triggers off for the renumbering only.
  await renumber(dst, 'channel', (await dst.query(`select id from channel where code = '__default_channel__'`)).rows[0].id, 7_000_001);
  const roots = (await dst.query(`select id from collection where "isRoot" = true`)).rows.map(r => r.id); await dst.query('begin'); await dst.query(`set local session_replication_role = replica`);
  for (const id of roots) { await dst.query(`delete from collection_closure where id_ancestor = $1 or id_descendant = $1`, [id]); await dst.query(`delete from collection_channels_channel where "collectionId" = $1`, [id]); await dst.query(`delete from collection_translation where "baseId" = $1`, [id]); await dst.query(`delete from collection where id = $1`, [id]); } await dst.query('commit');
});
after(async () => { await src?.end(); await dst?.end(); await admin?.query(`drop database if exists ${TGT}`).catch(() => {}); await admin?.end(); });

test('what a merchant owns is found completely and nothing else: every collected table is classified, and no collected row references another merchant', async () => {
  const s = await readSchema(src); const a = await collect(src, s, 'store-a'); const b = await collect(src, s, 'store-b');
  for (const t of a.rows.keys()) assert.ok(CLASSIFICATION[t], `${t} is classified`); assert.deepEqual(dangling(s, a.rows, a.rootCollections), [], 'A references nothing that is not A\'s'); assert.deepEqual(dangling(s, b.rows, b.rootCollections), []);
  const ids = (c: typeof a, t: string) => new Set([...(c.rows.get(t)?.values() ?? [])].map(r => r.id)); for (const t of ['product', 'product_variant', 'customer', 'order', 'order_line', 'payment', 'collection', 'promotion', 'user', 'administrator', 'role', 'asset']) { const x = ids(a, t), y = ids(b, t); for (const id of x) assert.ok(!y.has(id), `${t} ${id} is in both merchants`); }
  const counts = Object.fromEntries([...a.rows].map(([t, r]) => [t, r.size])); for (const t of ['product', 'product_variant', 'customer', 'order', 'payment', 'collection', 'promotion', 'administrator', 'user', 'history_entry']) assert.ok(counts[t] >= 1, `A has ${t} rows to move (${JSON.stringify(counts)})`);
  assert.ok(![...a.rows.keys()].some(t => ['session', 'search_index_item', 'job_record'].includes(t)), 'sessions, the search index and the queue are not copied');
  console.log('MOVER tables', a.rows.size, 'rows', [...a.rows.values()].reduce((n, r) => n + r.size, 0));
});

test('refusals: a clash of ids, an existing channel, and a foreign reference each stop the copy and change nothing on the target', async () => {
  const s = await readSchema(src); const a = await collect(src, s, 'store-a'); const pid = [...a.rows.get('product')!.values()][0].id;
  const before = (await dst.query(`select count(*)::int n from product`)).rows[0].n;
  await dst.query(`insert into product ("createdAt","updatedAt",enabled,"featuredAssetId") values (now(),now(),true,null) returning id`); const dummy = (await dst.query(`select max(id) id from product`)).rows[0].id; await dst.query(`update product set id = $1 where id = $2`, [pid, dummy]);
  await assert.rejects(copyMerchant(src, dst, 'store-a'), /Id collision in product/); await dst.query(`delete from product where id = $1`, [pid]); assert.equal((await dst.query(`select count(*)::int n from product`)).rows[0].n, before);
  // a foreign reference: make one of A's variants point at one of B's assets, in a throw-away copy of the check (the source is not modified)
  const b = await collect(src, s, 'store-b'); const rows = new Map([...a.rows].map(([t, m]) => [t, new Map([...m].map(([k, r]) => [k, { ...r }]))])); const bVariant = [...b.rows.get('product_variant')!.values()][0].id;
  const line = [...rows.get('order_line')!.values()][0]; line.productVariantId = bVariant; assert.ok(dangling(s, rows, a.rootCollections).some(d => d.startsWith('order_line.productVariantId')), 'an order line pointing at another merchant\'s variant is detected');
  assert.equal((await dst.query(`select count(*)::int n from channel where code = 'store-a'`)).rows[0].n, 0, 'nothing was copied by the refused attempts');
});

test('copy merchant A to the target: verified identical, B untouched, and the copy is all-or-nothing', async () => {
  const r = await copyMerchant(src, dst, 'store-a'); assert.ok(r.rows > 30, `${r.rows} rows in ${r.tables} tables`);
  const v = await verifyMerchant(src, dst, 'store-a'); assert.deepEqual(v.mismatches, []); assert.equal(v.ok, true); assert.ok(Object.values(v.counts).every(c => c.source === c.target));
  assert.equal((await dst.query(`select count(*)::int n from channel where code = 'store-b'`)).rows[0].n, 0, 'B did not come along'); assert.equal((await dst.query(`select count(*)::int n from customer where "emailAddress" like 'mover-b%'`)).rows[0].n, 0);
  await assert.rejects(copyMerchant(src, dst, 'store-a'), /already has a channel/, 'a second copy is refused');
  // verification catches tampering
  await dst.query(`update product_variant_price set price = price + 1 where "variantId" in (select "productVariantId" from product_variant_channels_channel where "channelId" = (select id from channel where code = 'store-a') limit 1)`); const bad = await verifyMerchant(src, dst, 'store-a'); assert.equal(bad.ok, false); assert.ok(bad.mismatches.some(x => /product_variant_price/.test(x)), bad.mismatches.join('; ')); await dst.query(`update product_variant_price set price = price - 1 where "variantId" in (select "productVariantId" from product_variant_channels_channel where "channelId" = (select id from channel where code = 'store-a') limit 1)`); assert.equal((await verifyMerchant(src, dst, 'store-a')).ok, true);
});

test('an engine booted on the target serves the merchant through the real APIs: same products, same order, the shopper signs in with the same password, staff sign in, others are absent', async () => {
  await src.end(); await dst.end(); src = dst = undefined as any;
  const t = twoMerchantEngine(__filename, { attachTo: TGT }); await t.attach(['A'], { A: { storeId: 'store_a', account: 'acct_merchantA', publishableKey: 'pk_A' } });
  try {
    const s = seeded.A; const names = (await t.shop('A', `query{ products{ items{ name } } collections{ items{ name } } }`)).data; assert.deepEqual(names.products.items.map((p: any) => p.name), [s.productName]); assert.deepEqual(names.collections.items.map((c: any) => c.name), ['Mugs A']);
    const login = await t.shop('A', `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename ... on CurrentUser{ identifier } } }`, { u: s.email, p: s.password }); assert.equal(login.data.login.__typename, 'CurrentUser', JSON.stringify(login)); assert.equal(login.data.login.identifier, s.email, 'the shopper\'s own address, never the scoped form');
    const orders = (await t.shop('A', `query{ activeCustomer{ orders{ items{ code state totalWithTax } } } }`, undefined, login.token)).data.activeCustomer.orders.items; assert.ok(orders.some((o: any) => o.code === s.orderCode && o.state === 'PaymentSettled'), `the paid order moved: ${JSON.stringify(orders)}`);
    const staff = (await t.m.A.x(`query{ staffMembers{ email } }`)).staffMembers.map((x: any) => x.email); assert.ok(staff.includes('staff-a@example.com') && staff.includes('owner-a@example.com'), `staff moved: ${staff}`);
    const adminOrders = (await t.m.A.x(`query{ orders{ items{ code } } customers{ items{ emailAddress } } promotions{ items{ couponCode } } }`)); assert.ok(adminOrders.orders.items.some((o: any) => o.code === s.orderCode)); assert.ok(adminOrders.promotions.items.some((p: any) => p.couponCode === 'SAVEA'));
    assert.ok(!adminOrders.customers.items.some((c: any) => /mover-b/.test(c.emailAddress)), 'no trace of B');
    const v0 = (await t.m.A.x(`query{ products{ items{ variants{ stockOnHand stockAllocated } } } }`)).products.items[0].variants[0]; assert.deepEqual([v0.stockOnHand, v0.stockAllocated], [30, 2], 'stock moved with its allocation (30 on hand, 2 sold and allocated)');
    const unknown = await t.shopRaw(`iso-B-token-0123456789`, `query{ products{ items{ name } } }`); assert.ok(unknown.errors?.length, 'B\'s channel does not exist on the target');
    // the search index is derived data and is not copied: empty until the merchant is reindexed through the signed control route, then complete
    const found = () => t.shop('A', `query{ search(input:{ term:"Mover mug", groupByProduct:true, take:10 }){ items{ productName } } }`).then(r => (r.data?.search?.items ?? []).map((i: any) => i.productName));
    assert.deepEqual(await found(), [], 'not searchable until reindexed'); const body = JSON.stringify({ storeId: 'store_a' }); const rx = await fetch(`${t.BASE}/control/reindex`, { method: 'POST', headers: { 'content-type': 'application/json', 'oss-signature': sign(t.CONTROL, body) }, body }); assert.equal(rx.status, 202);
    for (let i = 0; i < 40 && !(await found()).length; i++) await new Promise(r => setTimeout(r, 250)); assert.deepEqual(await found(), [s.productName], 'searchable after the reindex'); assert.equal((await fetch(`${t.BASE}/control/reindex`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 401);
    // new writes work on the target, and ids do not collide
    const added = await t.A.addProduct(t.m.A.x, { title: 'Created after the move', priceMinor: 500, sku: 'MV-NEW', status: 'published', onHand: 3 }); assert.equal(added.ok, true, JSON.stringify(added));
  } finally { await t.stop(); }
});
