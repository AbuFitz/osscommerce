import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { twoMerchantEngine, type Who } from './harness.ts';

/**
 * Two merchants on one shared engine and one real PostgreSQL. Every merchant-owned thing is created at A and at B, and then each is tried from the other side, through BOTH APIs.
 * The failure that started this suite: a Shop API request with no channel token returned every merchant's products and the platform's default channel token.
 */
const e = twoMerchantEngine(__filename); const { m, shop, shopRaw } = e;
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 15000) => { const end = Date.now() + ms; let v = await f(); while (!ok(v) && Date.now() < end) { await new Promise(r => setTimeout(r, 250)); v = await f(); } return v; };
const other = (k: Who): Who => (k === 'A' ? 'B' : 'A');
const ids: Record<Who, { product: string; variant: string; collection?: string; order: string; orderCode: string; session: string; customerEmail: string }> = {} as any;

before(async () => {
  await e.start();
  for (const k of ['A', 'B'] as const) {
    assert.equal((await e.A.addProduct(m[k].x, { title: `Secret mug ${k}`, priceMinor: 1000, sku: `SHOP-${k}`, status: 'published', onHand: 20 })).ok, true);
    const p = (await shop(k, `query{ products{ items{ id slug variants{ id } } } }`)).data.products.items.find((x: any) => x.slug.includes('secret-mug'))!;
    const cart = await shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename ... on Order{ id code } } }`, { v: p.variants[0].id });
    ids[k] = { product: p.id, variant: p.variants[0].id, order: cart.data.addItemToOrder.id, orderCode: cart.data.addItemToOrder.code, session: cart.token!, customerEmail: `shopper-${k.toLowerCase()}@example.com` };
  }
});
after(async () => { await e.stop(); });

test('a Shop API request that names no merchant is refused: no token, the default channel token, and a made-up token reveal nothing', async () => {
  const q = `query{ products{ items{ name } } activeChannel{ code token } }`;
  for (const [label, token] of [['no token', null], ['default channel token', e.defaultToken]] as const) {
    const r = await shopRaw(token, q); assert.ok(r.errors?.length, `${label}: refused`); assert.equal(r.data?.products ?? null, null); assert.ok(!JSON.stringify(r).includes('Secret mug'), `${label}: no catalogue`); assert.ok(!JSON.stringify(r).includes(e.defaultToken), `${label}: the default channel token is never shown`);
  }
  assert.ok((await shopRaw('not-a-real-token', q)).errors?.length);
  const own = await shop('A', q); assert.deepEqual(own.data.products.items.map((x: any) => x.name), ['Secret mug A'], 'a merchant\'s own token sees only that merchant');
});

test('each merchant\'s storefront shows only its own catalogue, by list, by id, by slug and by search', async () => {
  for (const k of ['A', 'B'] as const) {
    const o = other(k);
    const list = (await shop(k, `query{ products{ items{ name } totalItems } }`)).data.products; assert.deepEqual(list.items.map((x: any) => x.name), [`Secret mug ${k}`]); assert.equal(list.totalItems, 1);
    assert.equal((await shop(k, `query($id:ID!){ product(id:$id){ name } }`, { id: ids[o].product })).data.product, null, `${k} cannot fetch ${o}'s product by id`);
    assert.equal((await shop(k, `query{ product(slug:"secret-mug-${o.toLowerCase()}"){ name } }`)).data.product, null, `${k} cannot fetch ${o}'s product by slug`);
    const found = await until(() => shop(k, `query{ search(input:{ term:"Secret mug", groupByProduct:true, take:20 }){ totalItems items{ productName } } }`), r => (r.data?.search?.items ?? []).length > 0); assert.deepEqual((found.data?.search?.items ?? []).map((x: any) => x.productName), [`Secret mug ${k}`], `search at ${k} finds only ${k}'s products: ${JSON.stringify(found)}`);
    const cross = await shop(k, `query{ search(input:{ term:"${o}", groupByProduct:true, take:20 }){ items{ productName } } }`); assert.ok(!(cross.data?.search?.items ?? []).some((i: any) => i.productName === `Secret mug ${o}`), `search at ${k} never returns ${o}'s product`);
  }
});

test('an order, a basket and a session belong to one merchant: another merchant\'s code, id or session token reveals and changes nothing', async () => {
  for (const k of ['A', 'B'] as const) {
    const o = other(k);
    // the other merchant's order code, with and without its own session
    assert.equal((await shop(k, `query($c:String!){ orderByCode(code:$c){ code } }`, { c: ids[o].orderCode })).data?.orderByCode ?? null, null, `${k} cannot read ${o}'s order by code`);
    assert.equal((await shop(k, `query($c:String!){ orderByCode(code:$c){ code } }`, { c: ids[o].orderCode }, ids[o].session)).data?.orderByCode ?? null, null, `${o}'s own session token does not open its order through ${k}'s storefront`);
    // replaying the other merchant's session token at this merchant's storefront
    const replay = await shop(k, `query{ activeOrder{ code lines{ productVariant{ name } } } }`, undefined, ids[o].session); assert.ok(!JSON.stringify(replay).includes(ids[o].orderCode) && !JSON.stringify(replay).includes(`Secret mug ${o}`), `${o}'s basket is not shown through ${k}'s storefront: ${JSON.stringify(replay)}`);
    // adding the other merchant's variant, or its shipping method, to this merchant's basket
    const add = await shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename ... on ErrorResult{ message } } }`, { v: ids[o].variant }, ids[k].session); assert.ok(add.errors?.length || add.data.addItemToOrder.__typename !== 'Order', `${k} cannot buy ${o}'s variant: ${JSON.stringify(add)}`);
    const theirs = (await shop(o, `query{ eligibleShippingMethods{ id } }`, undefined, ids[o].session)).data?.eligibleShippingMethods?.map((x: any) => x.id) ?? [];
    const setm = await shop(k, `mutation($id:[ID!]!){ setOrderShippingMethod(shippingMethodId:$id){ __typename ... on ErrorResult{ message } } }`, { id: theirs.length ? theirs : ['999'] }, ids[k].session); assert.ok(setm.errors?.length || setm.data.setOrderShippingMethod.__typename !== 'Order', `${k} cannot use ${o}'s shipping method: ${JSON.stringify(setm)}`);
  }
  const lines = (await shop('A', `query{ activeOrder{ lines{ productVariant{ name } } } }`, undefined, ids.A.session)).data.activeOrder.lines.map((l: any) => l.productVariant.name); assert.ok(lines.every((n: string) => /Secret mug A/.test(n)), 'A\'s basket still holds only A\'s item');
});

test('the Admin API as a merchant: own records only, by list and by id, for every merchant-owned thing', async () => {
  for (const k of ['A', 'B'] as const) {
    const o = other(k); const x = m[k].x;
    const products = (await x(`query{ products{ items{ id name } } }`)).products.items.map((p: any) => p.name); assert.deepEqual(products, [`Secret mug ${k}`]);
    assert.equal((await x(`query($id:ID!){ product(id:$id){ name } }`, { id: ids[o].product })).product, null, `${k} cannot read ${o}'s product by id`);
    assert.equal((await x(`query($id:ID!){ productVariant(id:$id){ name } }`, { id: ids[o].variant })).productVariant, null);
    assert.equal((await x(`query($id:ID!){ order(id:$id){ code } }`, { id: ids[o].order })).order, null, `${k} cannot read ${o}'s order by id`);
    const orders = (await x(`query{ orders{ items{ code } } }`)).orders.items.map((q: any) => q.code); assert.ok(!orders.includes(ids[o].orderCode), `${k}'s order list does not include ${o}'s`);
    assert.ok(!(await x(`query{ customers{ items{ emailAddress } } }`)).customers.items.some((c: any) => /shopper-/.test(c.emailAddress) && c.emailAddress.includes(o.toLowerCase())), 'customers are per merchant');
    // the platform's own channel and every other merchant's channel are not visible
    await assert.rejects(x(`query{ channels{ items{ code token } } }`), /authorized|permission|denied/i, `${k} cannot list channels`);
    const active = (await x(`query{ activeChannel{ code token } }`)).activeChannel; assert.equal(active.code, m[k].channelCode);
  }
});

test('a merchant\'s administrator session is bound to its channel: A\'s session with B\'s channel token is refused, and so is the platform\'s default channel', async () => {
  const sessionA = (await (await fetch(e.ADMIN_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m.A.token }, body: JSON.stringify({ query: `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename } }`, variables: { u: m.A.ownerEmail, p: m.A.ownerPassword } }) })).headers.get('vendure-auth-token'))!;
  const probe = (token: string | null) => e.adminRaw(token, sessionA, `query{ products{ items{ name } } orders{ items{ code } } customers{ items{ emailAddress } } }`);
  for (const [label, token] of [['B\'s token', m.B.token], ['the default channel token', e.defaultToken], ['no token', null]] as const) {
    const r = await probe(token); assert.ok(r.errors?.length, `${label}: refused`); assert.ok(!JSON.stringify(r).includes('Secret mug'), `${label}: nothing from any store`);
  }
  assert.deepEqual((await probe(m.A.token)).data.products.items.map((p: any) => p.name), ['Secret mug A'], 'and its own channel works');
});

test('data invariant: no row in any channel link table belongs to two merchants, and every merchant-owned entity belongs to a merchant', async () => {
  const links: string[] = (await e.raw().query(`select table_name n from information_schema.tables where table_schema='public' and table_name like '%\\_channels\\_channel'`)).map((r: any) => r.n);
  assert.ok(links.length >= 15);
  for (const t of links) {
    const entityCol = (await e.raw().query(`select column_name c from information_schema.columns where table_schema='public' and table_name=$1 and column_name <> 'channelId'`, [t]))[0].c;
    // The two roles Vendure gives every channel (the platform's SuperAdmin and the shared Customer role) are platform roles by design; every other role belongs to one merchant.
    const platformRole = t === 'role_channels_channel' ? ` and "${entityCol}" not in (select id from role where code in ('__super_admin_role__', '__customer_role__'))` : '';
    // The one operator-created 'stripe-connect' payment method is assigned to every merchant's channel. It holds no merchant data (no arguments): the account is resolved per request from the channel. Any other payment method belongs to one merchant.
    const sharedMethod = t === 'payment_method_channels_channel' ? ` and "${entityCol}" not in (select id from payment_method where code = 'stripe-connect')` : '';
    const both = await e.raw().query(`select "${entityCol}" id from "${t}" where "channelId" in ($1, $2)${platformRole}${sharedMethod} group by 1 having count(distinct "channelId") > 1`, [m.A.channelId, m.B.channelId]);
    assert.deepEqual(both, [], `${t}: a row is linked to both merchants`);
  }
  const dual = await e.raw().query(`select pvp."variantId" v from product_variant_price pvp where pvp."channelId" in ($1,$2) group by 1 having count(distinct pvp."channelId") > 1`, [m.A.channelId, m.B.channelId]); assert.deepEqual(dual, [], 'a variant has prices in both merchants');
  const orphans = await e.raw().query(`select p.id from product p left join product_channels_channel pc on pc."productId" = p.id and pc."channelId" in ($1,$2) where pc."productId" is null and p."deletedAt" is null and p.id in (select "productId" from product_translation where name like 'Secret mug%')`, [m.A.channelId, m.B.channelId]); assert.deepEqual(orphans, [], 'every merchant product is in a merchant channel');
  // the default (platform) channel does hold everything: that is exactly why it is closed to the Shop API on a shared cell
  const def = (await e.raw().query(`select count(*)::int n from product_channels_channel pc join channel c on c.id = pc."channelId" where c.code = '__default_channel__'`))[0].n; assert.ok(def >= 2, 'the default channel holds every merchant\'s products (Vendure behaviour)');
});
