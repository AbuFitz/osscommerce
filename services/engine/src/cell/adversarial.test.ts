// Two merchants on ONE engine. Each has their own channel, role and administrator. Everything here goes over real HTTP with each merchant's own token and channel header,
// the way the portal and storefronts call it. Cross-merchant attempts must be refused or return nothing, never another store's data.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path'; import fs from 'node:fs';
import { mergeConfig, DefaultSearchPlugin } from '@vendure/core';
import { createTestEnvironment, testConfig, SqljsInitializer, registerInitializer } from '@vendure/testing';
import { parse } from 'graphql';
import { CatalogueFieldsPlugin } from './catalogue-fields.ts';
import { AssetServerPlugin } from '@vendure/asset-server-plugin';
import Stripe from 'stripe';
import { CellPlugin, MemGate } from './plugin.ts';
import { engineLogin, httpExec, EngineError } from '../../../../apps/portal/src/lib/engine/exec.ts';
import * as A from '../../../../apps/portal/src/lib/engine/adapter.ts';
import { ensureTaxCategories } from '../../../../apps/portal/src/lib/engine/catalogue.ts';
import { provisionStore } from './provision-store.ts';
import { VisitorService } from './visitors.ts';
import { OssOutbox } from './outbox-entity.ts';
import { TransactionalConnection } from '@vendure/core';

const outboxEvents = async () => (await server.app.get(TransactionalConnection).rawConnection.getRepository(OssOutbox).find()).map(r => JSON.parse(r.payload) as { type: string; recipient: { email: string }; data: Record<string, any> });
const callAs = async (k: 'A' | 'B', query: string, variables: Record<string, unknown>) => { const r = await fetch(`http://localhost:${testConfig.apiOptions.port}/${testConfig.apiOptions.adminApiPath}`, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].channelToken }, body: JSON.stringify({ query, variables }) }); return (await r.json()) as { data?: any; errors?: { message: string }[] }; };
const tokenOf = async (type: string, email: string) => { const ev = (await outboxEvents()).filter(e => e.type === type && e.recipient.email === email).pop(); return ev ? new globalThis.URL(ev.data.actionUrl).searchParams.get('t')! : null; };
const ACCEPT = 'mutation($t:String!,$p:String!){ acceptStaffToken(token:$t,password:$p) }';

const dir = path.join(__dirname, '.tmp-adversarial'); fs.mkdirSync(dir, { recursive: true }); registerInitializer('sqljs', new SqljsInitializer(dir));
const intents = new Map<string, any>(); const refunds: any[] = []; let n = 0;
const stripe: any = {
  async createPaymentIntent(_a: string, p: any) { const id = `pi_${++n}`; intents.set(id, { id, status: 'requires_payment_method', amount: p.amount, currency: p.currency, metadata: p.metadata, application_fee_amount: p.applicationFeeAmount }); return { id, clientSecret: `${id}_secret` }; },
  async retrievePaymentIntent(_a: string, id: string) { return intents.get(id); },
  async createRefund(a: string, p: any) { refunds.push({ a, ...p }); return { id: `re_${refunds.length}`, status: 'succeeded' }; },
};
const deps: any = { account: 'acct_1', seen: { markIfNew: async () => true }, orders: { byOrderCode: async () => null, setPaymentState: async () => {}, flagForReview: async () => {} }, checkout: { restrict: async () => {}, allow: async () => {} } };
const { server, adminClient, shopClient } = createTestEnvironment(mergeConfig(testConfig, {
  authOptions: { requireVerification: false, tokenMethod: 'bearer', superadminCredentials: { identifier: 'ops', password: 'long-random-pass' } },
  plugins: [DefaultSearchPlugin.init({ bufferUpdates: false }), CatalogueFieldsPlugin, AssetServerPlugin.init({ route: 'assets', assetUploadDir: path.join(dir, 'assets') }), CellPlugin.init({ stripe, sdk: new Stripe('sk_test_x'), account: 'acct_1', webhookSecret: 'whsec_x', feeBp: 50, refundsReturnFee: true, storeId: 'store_a', publishableKey: 'pk', checkoutGate: new MemGate(), controlSecret: 'c'.repeat(43), portalUrl: 'https://portal.example' }, deps)],
}));
const URL = `http://localhost:${testConfig.apiOptions.port}/${testConfig.apiOptions.adminApiPath}`; const g = (s: string) => parse(s);
type M = { x: ReturnType<typeof httpExec>; token: string; channelId: string; channelToken: string; adminId: string };
const m: Record<'A' | 'B', M> = {} as any; const ids: Record<string, Record<string, string>> = { A: {}, B: {} };

before(async () => {
  await server.init({ initialData: { defaultLanguage: 'en', defaultZone: 'UK', countries: [{ name: 'United Kingdom', code: 'GB', zone: 'UK' }], taxRates: [{ name: 'Standard', percentage: 20 }], shippingMethods: [], paymentMethods: [], collections: [] } as any, productsCsvPath: path.join(__dirname, '../../proofs/empty.csv'), customerCount: 0 });
  await adminClient.asSuperAdmin();
  await ensureTaxCategories((qq, v) => adminClient.query(g(qq), v));
  await adminClient.query(g(`mutation($i: CreatePaymentMethodInput!){ createPaymentMethod(input:$i){ id } }`), { i: { code: 'stripe-connect', enabled: true, handler: { code: 'stripe-connect', arguments: [] }, translations: [{ languageCode: 'en', name: 'Card' }] } });
  for (const k of ['A', 'B'] as const) {
    const token = `chan-${k}-token-0123456789`; const email = `owner-${k.toLowerCase()}@example.com`; const pw = `Long-merchant-pass-${k}-1`;
    const p = await provisionStore((qq, v) => adminClient.query(g(qq), v), { key: k.toLowerCase(), name: `Store ${k}`, channelToken: token, owner: { email, password: pw, firstName: k } });
    const again = await provisionStore((qq, v) => adminClient.query(g(qq), v), { key: k.toLowerCase(), name: `Store ${k}`, channelToken: token, owner: { email, password: pw } }); assert.deepEqual(again, p, 'provisioning twice changes nothing');
    const s = await engineLogin({ url: URL, channelToken: token }, email, pw); assert.ok(s, `login ${k}`);
    m[k] = { x: httpExec({ url: URL, channelToken: token }, s!.token), token: s!.token, channelId: p.channelId, channelToken: token, adminId: p.administratorId };
  }
  for (const k of ['A', 'B'] as const) {
    const r = await A.addProduct(m[k].x, { title: `Mug ${k}`, priceMinor: 1000, sku: `MUG-${k}`, status: 'published', onHand: 10 }); assert.equal(r.ok, true, r.message);
    ids[k].product = (await A.listProducts(m[k].x))[0].id;
  }
});
after(async () => { await server.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });

// ─── Adversarial cross-tenant tests, real Vendure engine, two merchants (A attacks B, B attacks A) ───
const SHOP = `http://localhost:${testConfig.apiOptions.port}/shop-api`;
const shopAs = async (k: 'A' | 'B', query: string, variables?: any, bearer?: string, ip = '203.0.113.50') => { const r = await fetch(SHOP, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].channelToken, 'x-forwarded-for': ip, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }); return { ...((await r.json()) as { data?: any; errors?: { message: string }[] }), token: r.headers.get('vendure-auth-token') ?? undefined }; };
const run = async (x: ReturnType<typeof httpExec>, q: string, v?: any) => { try { return { data: await x(q, v) }; } catch (e) { return { denied: e instanceof EngineError ? e.code : 'ERR', message: (e as Error).message }; } };

test('coupons: a code created by one merchant is not redeemable at another, and the same code can exist independently at both', async () => {
  const promo = (k: 'A' | 'B', pct: number) => m[k].x(`mutation($i:CreatePromotionInput!){ createPromotion(input:$i){ __typename ... on Promotion{ id } ... on ErrorResult{ message } } }`, { i: { enabled: true, couponCode: 'SAVE10', conditions: [], actions: [{ code: 'order_percentage_discount', arguments: [{ name: 'discount', value: String(pct) }] }], translations: [{ languageCode: 'en', name: `Save ${pct}`, description: '' }] } });
  const onlyA = await promo('A', 10); assert.equal(onlyA.createPromotion.__typename, 'Promotion');
  const basket = async (k: 'A' | 'B') => { const v = (await shopAs(k, `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id; const c = await shopAs(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v }); return c.token!; };
  const bTok = await basket('B'); const tryCode = (k: 'A' | 'B', t: string) => shopAs(k, `mutation{ applyCouponCode(couponCode:"SAVE10"){ __typename ... on Order{ discounts{ description } } ... on ErrorResult{ message } } }`, undefined, t);
  assert.equal((await tryCode('B', bTok)).data.applyCouponCode.__typename, 'CouponCodeInvalidError', 'A\'s coupon does not work at B');
  const second = await promo('B', 50); assert.equal(second.createPromotion.__typename, 'Promotion', 'B can create the same code (codes are per merchant)');
  const aTok = await basket('A'); const a = (await tryCode('A', aTok)).data.applyCouponCode; const b = (await tryCode('B', bTok)).data.applyCouponCode;
  assert.deepEqual([a.discounts[0].description, b.discounts[0].description], ['Save 10', 'Save 50'], 'each store redeems its own');
});

test('shop reads: another merchant\'s catalogue, order codes, payment and shipping methods are invisible', async () => {
  const idA = ids.A.product; const read = (k: 'A' | 'B', q: string, t?: string) => shopAs(k, q, undefined, t);
  assert.equal((await read('B', `query{ product(id:"${idA}"){ id name } }`)).data.product, null, 'A\'s product by id at B');
  assert.deepEqual((await read('B', `query{ products{ items{ name } } }`)).data.products.items.map((p: any) => p.name), ['Mug B'], 'B lists only its own');
  assert.deepEqual((await read('B', `query{ collections{ items{ name } } facets{ items{ name } } }`)).data.facets.items.map((f: any) => f.name).filter((n: string) => /A/.test(n) && /store/i.test(n)), [], 'no facet of A');
  // an order code from A, asked for at B (with and without a session)
  const made = await A.createManualOrder(m.A.x, { customer: { email: 'victim-order@example.com', firstName: 'V', lastName: 'O' }, items: [{ variantId: (await A.listOrderableItems(m.A.x)).find(i => i.sku === 'MUG-A')!.variantId, qty: 1 }], address: { fullName: 'V O', line1: '1 St', city: 'Bath', postcode: 'BA1 1AA' }, shippingMethodId: (await A.listShippingChoices(m.A.x))[0]?.id, payment: 'cash' }); assert.equal(made.ok, true, made.message);
  const code = (await m.A.x(`query($id:ID!){ order(id:$id){ code } }`, { id: made.id })).order.code as string;
  assert.equal((await read('B', `query{ orderByCode(code:"${code}"){ id code } }`)).data?.orderByCode ?? null, null, 'A\'s order code at B, no session'); const bTok = (await shopAs('B', `mutation{ addItemToOrder(productVariantId:"${(await shopAs('B', `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id}", quantity:1){ __typename } }`)).token;
  assert.equal((await read('B', `query{ orderByCode(code:"${code}"){ id code } }`, bTok)).data?.orderByCode ?? null, null, 'A\'s order code at B, with a B session');
  const pm = (await read('B', `query{ eligiblePaymentMethods{ code name } eligibleShippingMethods{ name } }`, bTok)).data; assert.ok(!JSON.stringify(pm).includes('Store A'), 'no other merchant\'s method names');
});

test('sign-in attempts at one merchant never lock a shopper out of another, even for the same address', async () => {
  const email = 'victim-lockout@example.com'; for (const k of ['A', 'B'] as const) assert.ok((await shopAs(k, `mutation($i:RegisterCustomerInput!){ registerCustomerAccount(input:$i){ __typename } }`, { i: { emailAddress: email, firstName: 'V', lastName: 'L', password: `Victim-pass-at-${k}-1` } })).data.registerCustomerAccount);
  // an attacker hammers store A with wrong passwords until A refuses
  let locked = false; for (let i = 0; i < 14 && !locked; i++) locked = /Too many attempts/.test(JSON.stringify((await shopAs('A', `mutation($u:String!,$p:String!){ login(username:$u,password:$p){ __typename ... on ErrorResult{ message } } }`, { u: email, p: `guess-${i}-xxxxxx` }, undefined, `198.51.100.${i}`))));
  assert.ok(locked, 'the attack is stopped at A');
  const real = await shopAs('B', `mutation($u:String!,$p:String!){ login(username:$u,password:$p){ __typename ... on ErrorResult{ message } } }`, { u: email, p: 'Victim-pass-at-A-1' }, undefined, '192.0.2.77');
  assert.ok(!/Too many attempts/.test(JSON.stringify(real)), `B is not locked by what happened at A (got ${JSON.stringify(real).slice(0, 140)})`);   // (this engine has no scoped identity, so B's own password is not a separate account here; that is what the proof of concept fixes)
});

test('aliased sign-in guesses in one request are counted, not a way round the limit', async () => {
  const aliases = Array.from({ length: 25 }, (_, i) => `a${i}: login(username:"alias-victim@example.com", password:"guess-${i}-xxxxxxx"){ __typename }`).join(' ');
  const first = await shopAs('A', `mutation{ ${aliases} }`, undefined, undefined, '198.51.100.200'); assert.match(JSON.stringify(first), /Too many attempts/, 'the request is stopped part-way');
  const next = await shopAs('A', `mutation{ login(username:"alias-victim@example.com", password:"another-guess-1"){ __typename } }`, undefined, undefined, '198.51.100.201'); assert.match(JSON.stringify(next), /Too many attempts/, 'and the very next attempt, from anywhere, is refused: the aliases were counted');
});

test('visitor hashes cannot be linked across merchants', async () => {
  const hit = (k: 'A' | 'B') => fetch(SHOP, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].channelToken, 'x-forwarded-for': '203.0.113.99', 'user-agent': 'Mozilla/5.0 Probe' }, body: JSON.stringify({ query: `mutation{ trackVisit(input:{ kind:"page", path:"/" }) }` }) });
  await hit('A'); await hit('B'); const rows = await server.app.get(TransactionalConnection).rawConnection.query(`select "channelId", hash from oss_visit where day = (select max(day) from oss_visit) order by "channelId"`);
  const num = (id: string) => String(Number(String(id).replace(/\D/g, ''))); const a = rows.find((r: any) => r.channelId === num(m.A.channelId)).hash, b = rows.find((r: any) => r.channelId === num(m.B.channelId)).hash; assert.notEqual(a, b, 'the same person gets a different hash at each merchant');
});

test('platform-wide operations stay closed to a merchant session', async () => {
  for (const [name, q] of [['reindex search', `mutation{ reindex{ id } }`], ['list jobs', `query{ jobs{ items{ id } } }`], ['tax rates', `query{ taxRates{ items{ id } } }`], ['edit a tax rate', `mutation{ updateTaxRate(input:{ id:"1", value:99 }){ id } }`], ['payment methods', `query{ paymentMethods{ items{ id } } }`], ['all channels', `query{ channels{ items{ code } } }`], ['create a channel', `mutation{ createChannel(input:{ code:"evil", token:"evil-token", defaultLanguageCode:en, pricesIncludeTax:true, currencyCode:GBP, defaultTaxZoneId:"1", defaultShippingZoneId:"1" }){ __typename } }`], ['all administrators', `query{ administrators{ items{ emailAddress } } }`], ['global settings', `query{ globalSettings{ id } }`], ['run a scheduled task', `mutation{ runScheduledTask(id:"clean-sessions"){ success } }`]] as const) assert.ok((await run(m.A.x, q)).denied, `refused: ${name}`);
});
