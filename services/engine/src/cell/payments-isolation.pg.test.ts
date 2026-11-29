import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path'; import fs from 'node:fs';
import { mergeConfig, DefaultSearchPlugin, TransactionalConnection, RequestContext, RequestContextService, User } from '@vendure/core';
import { createTestEnvironment, testConfig, PostgresInitializer, registerInitializer } from '@vendure/testing';
import { parse } from 'graphql';
import Stripe from 'stripe';
import { AssetServerPlugin } from '@vendure/asset-server-plugin';
import { CatalogueFieldsPlugin } from './catalogue-fields.ts';
import { CellPlugin, vendureWebhookPlatform } from './plugin.ts';
import { DbGates, DbMerchants } from './merchants.ts';
import { ScopedIdentityPlugin } from '../identity/plugin.ts';
import { engineLogin, httpExec } from '../../../../apps/portal/src/lib/engine/exec.ts';
import * as A from '../../../../apps/portal/src/lib/engine/adapter.ts';
import { ensureTaxCategories } from '../../../../apps/portal/src/lib/engine/catalogue.ts';
import { provisionStore } from './provision-store.ts';
import { sign } from './outbox.ts';
import type { PaymentIntentLite, StripePort } from './stripe-port.ts';

/**
 * Hostile multi-merchant payment scenarios on ONE engine and ONE real PostgreSQL database with two merchants, each with its own connected Stripe account.
 * Nothing here is stubbed except Stripe itself, which is an in-memory model that, like the real API, refuses to show an account another account's PaymentIntent.
 */
const dir = path.join(__dirname, '.tmp-payments-isolation'); fs.mkdirSync(dir, { recursive: true }); registerInitializer('postgres', new PostgresInitializer());
const ACCOUNT = { A: 'acct_merchantA', B: 'acct_merchantB' } as const; const STORE = { A: 'store_a', B: 'store_b' } as const; const PK = { A: 'pk_test_A', B: 'pk_test_B' } as const;
const CONTROL = 'c'.repeat(43); const WHSEC = 'whsec_test_platform';

// A Stripe model. `leaky` turns off the cross-account refusal, to prove our own checks hold even if the processor were wrong.
type Intent = PaymentIntentLite & { account: string }; const intents = new Map<string, Intent>(); const refunds: { account: string; paymentIntentId: string; amount: number }[] = []; let n = 0; let leaky = false;
const stripe: StripePort = {
  async createPaymentIntent(account, p) { const id = `pi_${++n}`; intents.set(id, { id, account, status: 'requires_payment_method', amount: p.amount, currency: p.currency, metadata: p.metadata }); return { id, clientSecret: `${id}_secret` }; },
  async retrievePaymentIntent(account, id) { const i = intents.get(id); if (!i || (!leaky && i.account !== account)) throw new Error(`No such payment_intent: ${id}`); return i; },
  async createRefund(account, p) { const i = intents.get(p.paymentIntentId); if (!i || (!leaky && i.account !== account)) throw new Error('No such payment_intent'); refunds.push({ account, paymentIntentId: p.paymentIntentId, amount: p.amount }); return { id: `re_${refunds.length}`, status: 'succeeded' }; },
};
const sdk = new Stripe('sk_test_x'); const delivered: { body: string }[] = [];
const processed = async (account: string, id: string) => (await db().query(`insert into oss_processed_event (account, event_id) values ($1, $2) on conflict do nothing returning event_id`, [account, id])).length > 0;
const merchants = new DbMerchants(() => server.app.get(TransactionalConnection), 0); const rawSql = (q: string, p: unknown[] = []) => db().query(q, p); const gates = new DbGates(rawSql);
let opCtx: RequestContext;
const upsertMerchant = async (b: { storeId: string; channelCode: string; account: string | null; publishableKey: string }) => { const ch = (await db().query('select id from channel where code = $1', [b.channelCode]))[0]; if (!ch) throw new Error('No channel has that code.'); await merchants.upsert({ storeId: b.storeId, channelId: String(ch.id), account: b.account, publishableKey: b.publishableKey }); };

const { server, adminClient } = createTestEnvironment(mergeConfig(testConfig, {
  dbConnectionOptions: { type: 'postgres', host: process.env.TEST_PG_HOST ?? '127.0.0.1', port: Number(process.env.TEST_PG_PORT ?? 5544), username: 'postgres', password: '', database: 'x' } as never,
  authOptions: { requireVerification: false, tokenMethod: 'bearer', superadminCredentials: { identifier: 'ops', password: 'long-random-pass' } },
  plugins: [ScopedIdentityPlugin, DefaultSearchPlugin.init({ bufferUpdates: false }), CatalogueFieldsPlugin, AssetServerPlugin.init({ route: 'assets', assetUploadDir: path.join(dir, 'assets') }),
    CellPlugin.init({ stripe, sdk, webhookSecrets: [WHSEC], merchants, gates, upsertMerchant, controlSecret: CONTROL, portalUrl: 'https://portal.example',
      outbox: { cellId: 'cell_shared', secret: 's'.repeat(43), url: 'https://cp/ingest', intervalMs: 3_600_000, post: async (_u, i) => { delivered.push({ body: i.body }); return { status: 200 }; } } },
      vendureWebhookPlatform({ merchants, conn: () => server.app.get(TransactionalConnection), markIfNew: processed, gates, ctx: () => opCtx }))],
}));
const db = () => server.app.get(TransactionalConnection).rawConnection;
const g = (s: string) => parse(s);
const BASE = `http://localhost:${testConfig.apiOptions.port}`; const SHOP_URL = `${BASE}/shop-api`; const ADMIN_URL = `${BASE}/admin-api`;
const m: Record<'A' | 'B', { x: ReturnType<typeof httpExec>; token: string; channelId: string }> = {} as any;
const shop = async (k: 'A' | 'B', query: string, variables?: any, bearer?: string) => { const r = await fetch(SHOP_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].token, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }); const j = await r.json() as { data?: any; errors?: { message: string }[] }; return { ...j, token: r.headers.get('vendure-auth-token') ?? undefined }; };

before(async () => {
  await server.init({ initialData: { defaultLanguage: 'en', defaultZone: 'UK', countries: [{ name: 'United Kingdom', code: 'GB', zone: 'UK' }], taxRates: [{ name: 'Standard', percentage: 20 }], shippingMethods: [], paymentMethods: [], collections: [] } as any, productsCsvPath: path.join(__dirname, '../../proofs/products.csv'), customerCount: 0 });
  await db().query(`create table if not exists oss_processed_event (account text not null, event_id text not null, seen_at timestamptz not null default now(), primary key (account, event_id)); create table if not exists oss_cell_state (key text primary key, value jsonb not null, updated_at timestamptz not null default now());`);
  const rcs = server.app.get(RequestContextService); const user = await db().getRepository(User).findOne({ where: { identifier: 'ops' }, relations: ['roles', 'roles.channels'] }); opCtx = await rcs.create({ apiType: 'admin', ...(user ? { user } : {}) });
  await adminClient.asSuperAdmin(); await ensureTaxCategories((qq, v) => adminClient.query(g(qq), v));
  await adminClient.query(g(`mutation($i: CreatePaymentMethodInput!){ createPaymentMethod(input:$i){ id } }`), { i: { code: 'stripe-connect', enabled: true, handler: { code: 'stripe-connect', arguments: [] }, translations: [{ languageCode: 'en', name: 'Card' }] } });
  for (const k of ['A', 'B'] as const) {
    const token = `pay-${k}-token-0123456789`; const p = await provisionStore((qq, v) => adminClient.query(g(qq), v), { key: k.toLowerCase(), name: `Store ${k}`, channelToken: token, owner: { email: `owner-${k.toLowerCase()}@example.com`, password: `Long-merchant-pass-${k}-1` } });
    const dbChannelId = String(p.channelId).replace(/^T_/, '');      // the API's encoded id -> the database id Vendure puts on every request context
    await merchants.upsert({ storeId: STORE[k], channelId: dbChannelId, account: ACCOUNT[k], publishableKey: PK[k] });
    const s = await engineLogin({ url: ADMIN_URL, channelToken: token }, `owner-${k.toLowerCase()}@example.com`, `Long-merchant-pass-${k}-1`); m[k] = { x: httpExec({ url: ADMIN_URL, channelToken: token }, s!.token), token, channelId: dbChannelId };
    assert.equal((await A.addProduct(m[k].x, { title: `Mug ${k}`, priceMinor: 1000, sku: `PAY-${k}`, status: 'published', onHand: 50 })).ok, true);
  }
});
after(async () => { await server.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });

/** A guest checkout up to the point of paying. */
async function checkout(k: 'A' | 'B', email = `buyer-${k}@example.com`) {
  const v = (await shop(k, `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id;
  const cart = await shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v }); const t = cart.token!; assert.ok(t);
  await shop(k, `mutation($i:CreateCustomerInput!){ setCustomerForOrder(input:$i){ __typename } }`, { i: { emailAddress: email, firstName: 'Buyer', lastName: k } }, t);
  await shop(k, `mutation($i:CreateAddressInput!){ setOrderShippingAddress(input:$i){ __typename } }`, { i: { fullName: 'Buyer', streetLine1: '1 High St', city: 'Watford', postalCode: 'WD24 6SX', countryCode: 'GB' } }, t);
  const methods = (await shop(k, `query{ eligibleShippingMethods{ id } }`, undefined, t)).data.eligibleShippingMethods; await shop(k, `mutation($id:[ID!]!){ setOrderShippingMethod(shippingMethodId:$id){ __typename } }`, { id: [methods[0].id] }, t);
  const o = (await shop(k, `mutation{ transitionOrderToState(state:"ArrangingPayment"){ __typename ... on Order{ code totalWithTax } } }`, undefined, t)).data.transitionOrderToState; assert.equal(o.__typename, 'Order', JSON.stringify(o));
  return { token: t, code: o.code as string, total: o.totalWithTax as number };
}
const session = (k: 'A' | 'B', t: string) => shop(k, `mutation{ createPaymentSession{ paymentIntentId publishableKey stripeAccount amount orderCode } }`, undefined, t);
const pay = (k: 'A' | 'B', t: string, intent: string) => shop(k, `mutation($i:PaymentInput!){ addPaymentToOrder(input:$i){ __typename ... on Order{ code state } ... on ErrorResult{ message } } }`, { i: { method: 'stripe-connect', metadata: { paymentIntentId: intent } } }, t);
const payState = async (code: string) => (await db().query(`select "customFieldsOsspaymentstate" s, state from "order" where code = $1`, [code]))[0] as { s: string; state: string };
const webhook = async (event: object, opts: { secret?: string } = {}) => { const payload = JSON.stringify(event); const header = sdk.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? WHSEC }); const r = await fetch(`${BASE}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': header }, body: payload }); return r.status; };
const ev = (id: string, account: string | undefined, object: any, type = 'payment_intent.succeeded') => ({ id, object: 'event', type, ...(account ? { account } : {}), created: Math.floor(Date.now() / 1000), data: { object } });
const control = async (path: string, body: object, secret = CONTROL, signed = true) => { const raw = JSON.stringify(body); const r = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signed ? { 'oss-signature': sign(secret, raw) } : {}) }, body: raw }); return { status: r.status, json: await r.json().catch(() => ({})) as any }; };

test('the merchant of a payment session is the request\'s channel: each shopper gets their own merchant\'s account, key and charge', async () => {
  const a = await checkout('A'); const b = await checkout('B');
  const sa = (await session('A', a.token)).data.createPaymentSession; const sb = (await session('B', b.token)).data.createPaymentSession;
  assert.deepEqual([sa.stripeAccount, sa.publishableKey], [ACCOUNT.A, PK.A]); assert.deepEqual([sb.stripeAccount, sb.publishableKey], [ACCOUNT.B, PK.B]);
  assert.equal(intents.get(sa.paymentIntentId)!.account, ACCOUNT.A, 'the charge was created on A\'s account'); assert.equal(intents.get(sb.paymentIntentId)!.account, ACCOUNT.B);
  assert.equal(intents.get(sa.paymentIntentId)!.metadata.storeId, STORE.A); assert.equal(intents.get(sb.paymentIntentId)!.metadata.storeId, STORE.B);
  // Nothing the browser sends can choose another merchant: extra arguments are not part of the mutation, and a shopper's basket belongs to the channel of its session.
  const cross = await session('B', a.token); assert.ok(cross.errors?.length, 'A\'s basket cannot be paid through B\'s channel');
});

test('paying an order with a PaymentIntent that belongs to the other merchant is refused, with the processor refusing AND with it wrongly agreeing', async () => {
  const a = await checkout('A'); const b = await checkout('B'); const sb = (await session('B', b.token)).data.createPaymentSession; intents.get(sb.paymentIntentId)!.status = 'succeeded';
  for (const mode of [false, true]) {
    leaky = mode; const r = await pay('A', a.token, sb.paymentIntentId); assert.equal(r.data.addPaymentToOrder.__typename, 'PaymentDeclinedError', `leaky=${mode}: ${JSON.stringify(r)}`);
    assert.notEqual((await payState(a.code)).state, 'PaymentSettled', 'A\'s order was not paid with B\'s money');
  }
  // A hostile merchant B creates a charge on ITS OWN account that names A's order code and amount, and it is paid.
  const forged = `pi_forged_${++n}`; intents.set(forged, { id: forged, account: ACCOUNT.B, status: 'succeeded', amount: a.total, currency: 'gbp', metadata: { orderCode: a.code, storeId: STORE.B } });
  for (const mode of [false, true]) { leaky = mode; const r = await pay('A', a.token, forged); assert.equal(r.data.addPaymentToOrder.__typename, 'PaymentDeclinedError', `forged intent, leaky=${mode}: ${JSON.stringify(r)}`); assert.notEqual((await payState(a.code)).state, 'PaymentSettled'); }
  leaky = false;
  const own = (await session('A', a.token)).data.createPaymentSession; intents.get(own.paymentIntentId)!.status = 'succeeded'; assert.equal((await pay('A', a.token, own.paymentIntentId)).data.addPaymentToOrder.state, 'PaymentSettled', 'its own payment is accepted');
  assert.notEqual((await payState(b.code)).state, 'PaymentSettled', 'B\'s order is untouched by any of this');
});

test('webhooks: one endpoint, the signed account selects the merchant, and an event can only ever touch that merchant\'s own orders', async () => {
  const a = await checkout('A'); const b = await checkout('B');
  const pi = (code: string, total: number, extra: any = {}) => ({ amount: total, currency: 'gbp', metadata: { orderCode: code }, ...extra });
  // Merchant A (the account is A's) names B's order code, with the right amount: nothing happens to B's order.
  assert.equal(await webhook(ev('evt_forge_1', ACCOUNT.A, pi(b.code, b.total))), 200); assert.equal((await payState(b.code)).s, 'pending', 'B\'s order was not marked paid by an event from A\'s account');
  // The same event from the right account applies.
  assert.equal(await webhook(ev('evt_ok_b', ACCOUNT.B, pi(b.code, b.total))), 200); assert.equal((await payState(b.code)).s, 'paid');
  // Replay: the same event again is applied once (state stays paid, and a refund event cannot be undone by replaying the earlier paid one).
  assert.equal(await webhook(ev('evt_ok_b', ACCOUNT.B, pi(b.code, b.total))), 200); assert.equal((await payState(b.code)).s, 'paid');
  // Dedupe is per (account, event id): the same event id arriving for the other merchant is its own event.
  assert.equal(await webhook(ev('evt_ok_b', ACCOUNT.A, pi(a.code, a.total))), 200); assert.equal((await payState(a.code)).s, 'paid', 'an event id seen for B does not suppress A\'s event with the same id');
  // Forged context: unknown account, no account, an account that is registered but an event naming the other store, a bad signature, a signature from the wrong secret.
  assert.equal(await webhook(ev('evt_f2', 'acct_nobody', pi(a.code, a.total))), 400); assert.equal(await webhook(ev('evt_f3', undefined, pi(a.code, a.total))), 400);
  assert.equal(await webhook(ev('evt_f4', ACCOUNT.A, pi(a.code, a.total, { metadata: { orderCode: a.code, storeId: STORE.B } }))), 400);
  assert.equal(await webhook(ev('evt_f5', ACCOUNT.A, pi(a.code, a.total)), { secret: 'whsec_attacker' }), 400);
  const refundedA = ev('evt_ref_a', ACCOUNT.A, { amount: a.total, amount_refunded: a.total, currency: 'gbp', metadata: { orderCode: a.code, storeId: STORE.A } }, 'charge.refunded'); assert.equal(await webhook(refundedA), 200); assert.equal((await payState(a.code)).s, 'refunded');
  assert.equal(await webhook(ev('evt_late_paid', ACCOUNT.A, pi(a.code, a.total))), 200); assert.equal((await payState(a.code)).s, 'refunded', 'a late "paid" cannot undo a refund');
});

test('account events restrict checkout for the merchant that owns the account, and nobody else', async () => {
  assert.equal(await webhook(ev('evt_acct_b', ACCOUNT.B, { charges_enabled: false, requirements: { disabled_reason: 'requirements.past_due' } }, 'account.updated')), 200);
  const a = await checkout('A'); const b = await checkout('B');
  assert.ok((await session('A', a.token)).data?.createPaymentSession, 'A is unaffected'); const r = await session('B', b.token); assert.ok(r.errors?.some(e => /unavailable/.test(e.message)), 'B is closed');
  assert.equal(await webhook(ev('evt_acct_b2', ACCOUNT.B, { charges_enabled: true, requirements: {} }, 'account.updated')), 200); assert.ok((await session('B', b.token)).data?.createPaymentSession, 'and reopens when Stripe says so');
});

test('refunds go to the right account, and a tampered payment pointing at the other merchant\'s charge is refused before Stripe is asked', async () => {
  const a = await checkout('A'); const s = (await session('A', a.token)).data.createPaymentSession; intents.get(s.paymentIntentId)!.status = 'succeeded'; await pay('A', a.token, s.paymentIntentId);
  const order = (await m.A.x(`query($c:String!){ orderByCode: orders(options:{ filter:{ code:{ eq:$c } } }){ items{ id lines{ id quantity } payments{ id transactionId amount } } } }`, { c: a.code })).orderByCode.items[0];
  const refund = (paymentId: string) => m.A.x(`mutation($i:RefundOrderInput!){ refundOrder(input:$i){ __typename ... on Refund{ state } ... on ErrorResult{ message } } }`, { i: { lines: [{ orderLineId: order.lines[0].id, quantity: 1 }], shipping: 0, adjustment: 0, paymentId, reason: 'test' } });
  const r1 = await refund(order.payments[0].id); assert.equal(r1.refundOrder.__typename, 'Refund', JSON.stringify(r1)); assert.deepEqual(refunds.map(x => x.account), [ACCOUNT.A], 'the refund went to A\'s account and nowhere else');
  // Tamper, on a fresh paid order so Vendure itself has no reason to refuse: the stored payment now points at a charge that belongs to B. (Reaching this state needs database access; the handler must still refuse.)
  const a2 = await checkout('A', 'second@example.com'); const s2 = (await session('A', a2.token)).data.createPaymentSession; intents.get(s2.paymentIntentId)!.status = 'succeeded'; assert.equal((await pay('A', a2.token, s2.paymentIntentId)).data.addPaymentToOrder.state, 'PaymentSettled');
  const order2 = (await m.A.x(`query($c:String!){ orders(options:{ filter:{ code:{ eq:$c } } }){ items{ id lines{ id } payments{ id } } } }`, { c: a2.code })).orders.items[0];
  const refund2 = () => m.A.x(`mutation($i:RefundOrderInput!){ refundOrder(input:$i){ __typename ... on Refund{ state } ... on ErrorResult{ message } } }`, { i: { lines: [{ orderLineId: order2.lines[0].id, quantity: 1 }], shipping: 0, adjustment: 0, paymentId: order2.payments[0].id, reason: 'test' } });
  const b = await checkout('B'); const sb = (await session('B', b.token)).data.createPaymentSession; intents.get(sb.paymentIntentId)!.status = 'succeeded';
  const before = refunds.length; await db().query(`update payment set "transactionId" = $1 where id = $2`, [sb.paymentIntentId, String(order2.payments[0].id).replace(/^T_/, '')]);
  leaky = true;       // even if the processor wrongly allowed A's account to reach B's charge, our own check must stop it
  let refused = false; try { const r2 = await refund2(); refused = r2.refundOrder.state === 'Failed' || r2.refundOrder.__typename !== 'Refund'; } catch { refused = true; } assert.ok(refused, 'the tampered refund must not succeed');
  leaky = false; assert.equal(refunds.length, before, 'no refund was ever sent to Stripe for B\'s charge');
  // And a merchant admin cannot refund the other merchant's order at all.
  const bOrder = (await m.B.x(`query($c:String!){ orders(options:{ filter:{ code:{ eq:$c } } }){ items{ id lines{ id } payments{ id } } } }`, { c: b.code })).orders.items[0];
  await assert.rejects(m.A.x(`mutation($i:RefundOrderInput!){ refundOrder(input:$i){ __typename } }`, { i: { lines: [{ orderLineId: bOrder.lines[0].id, quantity: 1 }], shipping: 0, adjustment: 0, paymentId: bOrder.payments?.[0]?.id ?? '1', reason: 'x' } }));
});

test('control routes: checkout is paused per merchant, stale and unsigned calls change nothing, and a connected account can belong to one merchant only', async () => {
  const seq = Date.now();
  assert.equal((await control('/control/checkout', { storeId: STORE.B, allowed: false, reason: 'merchant_paused', sequence: seq, source: 'merchant' })).status, 200);
  const a = await checkout('A'); const b = await checkout('B'); assert.ok((await session('A', a.token)).data?.createPaymentSession, 'pausing B leaves A open'); assert.ok((await session('B', b.token)).errors?.length, 'B is paused');
  assert.equal((await control('/control/checkout', { storeId: STORE.B, allowed: true, sequence: seq - 1, source: 'merchant' })).json.stale, true, 'an older "open" cannot undo a newer "paused"');
  assert.equal((await control('/control/checkout', { storeId: STORE.B, allowed: true, sequence: seq + 1, source: 'merchant' })).status, 200); assert.ok((await session('B', b.token)).data?.createPaymentSession, 'reopened');
  assert.equal((await control('/control/checkout', { storeId: 'store_unknown', allowed: false, sequence: seq, source: 'merchant' })).status, 404, 'an unknown store is not created by a pause');
  assert.equal((await control('/control/checkout', { storeId: STORE.A, allowed: false, sequence: seq }, CONTROL, false)).status, 401); assert.equal((await control('/control/checkout', { storeId: STORE.A, allowed: false, sequence: seq }, 'x'.repeat(43))).status, 401);
  assert.ok((await session('A', a.token)).data?.createPaymentSession, 'unauthorised calls changed nothing');
  // merchants: B cannot be given A's account, A cannot be moved to B's channel
  const clash = await control('/control/merchant', { storeId: STORE.B, channelCode: 'store-b', account: ACCOUNT.A, publishableKey: 'pk_x' }); assert.equal(clash.status, 409); assert.match(clash.json.error, /already belongs/);
  const move = await control('/control/merchant', { storeId: STORE.A, channelCode: 'store-b', account: ACCOUNT.A, publishableKey: 'pk_x' }); assert.equal(move.status, 409);
  assert.equal((await control('/control/merchant', { storeId: STORE.A, channelCode: 'store-a', account: ACCOUNT.A, publishableKey: 'pk_test_A2' })).status, 200); assert.equal((await session('A', (await checkout('A')).token)).data.createPaymentSession.publishableKey, 'pk_test_A2', 'a key rotation applies to A only');
  assert.equal((await db().query(`select count(*)::int n from oss_merchant where account = $1`, [ACCOUNT.A]))[0].n, 1, 'the database itself allows an account on one merchant only'); await assert.rejects(db().query(`insert into oss_merchant("storeId","channelId",account) values ('store_c','999',$1)`, [ACCOUNT.A]), /UQ_|unique|duplicate/i);
  await control('/control/merchant', { storeId: STORE.A, channelCode: 'store-a', account: ACCOUNT.A, publishableKey: PK.A });
});

test('background work keeps merchant context: the outbox attributes every event to the merchant that owns the order, including a sweep across the whole cell', async () => {
  const ob = (await import('./events.ts')).OutboxService; const svc = server.app.get(ob); delivered.length = 0;
  const codes = { A: (await db().query(`select o.code from "order" o join order_channels_channel oc on oc."orderId" = o.id where oc."channelId" = $1 and o.state = 'PaymentSettled' limit 1`, [m.A.channelId]))[0]?.code, B: (await db().query(`select o.code from "order" o join order_channels_channel oc on oc."orderId" = o.id where oc."channelId" = $1 and o.state = 'PaymentSettled' limit 1`, [m.B.channelId]))[0]?.code };
  if (!codes.B) { const b = await checkout('B'); const s = (await session('B', b.token)).data.createPaymentSession; intents.get(s.paymentIntentId)!.status = 'succeeded'; await pay('B', b.token, s.paymentIntentId); codes.B = b.code; }
  await svc.sweep(7); await svc.tick((CellPlugin.options.outbox!));
  const events = delivered.flatMap(d => JSON.parse(d.body)).flatMap((x: any) => Array.isArray(x.events) ? x.events : [x]);
  const byStore = new Map<string, Set<string>>(); for (const e of events) { const set = byStore.get(e.storeId) ?? new Set(); if (e.subject?.orderId) set.add(e.subject.orderId); byStore.set(e.storeId, set); }
  for (const [store, orderCodes] of byStore) for (const code of orderCodes) { const owner = (await db().query(`select ch.code from "order" o join order_channels_channel oc on oc."orderId" = o.id join channel ch on ch.id = oc."channelId" where o.code = $1 and ch.code <> '__default_channel__'`, [code]))[0]?.code; assert.equal(owner, store === STORE.A ? 'store-a' : 'store-b', `event for order ${code} was attributed to ${store} but the order belongs to ${owner}`); }
  assert.ok(byStore.has(STORE.A) || byStore.has(STORE.B), 'events were produced');
});
