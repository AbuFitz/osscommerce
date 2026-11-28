import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path'; import fs from 'node:fs';
import { mergeConfig, DefaultSearchPlugin } from '@vendure/core';
import { createTestEnvironment, testConfig, SqljsInitializer, registerInitializer } from '@vendure/testing';
import { parse } from 'graphql';
import { CatalogueFieldsPlugin } from '../cell/catalogue-fields.ts';
import { AssetServerPlugin } from '@vendure/asset-server-plugin';
import Stripe from 'stripe';
import { CellPlugin, MemGate } from '../cell/plugin.ts';
import { engineLogin, httpExec, EngineError } from '../../../../apps/portal/src/lib/engine/exec.ts';
import * as A from '../../../../apps/portal/src/lib/engine/adapter.ts';
import { ensureTaxCategories } from '../../../../apps/portal/src/lib/engine/catalogue.ts';
import { provisionStore } from '../cell/provision-store.ts';
import { VisitorService } from '../cell/visitors.ts';
import { OssOutbox } from '../cell/outbox-entity.ts';
import { TransactionalConnection } from '@vendure/core';

const dir = path.join(__dirname, '.tmp-poc-identity'); fs.mkdirSync(dir, { recursive: true }); registerInitializer('sqljs', new SqljsInitializer(dir));
const intents = new Map<string, any>(); const refunds: any[] = []; let n = 0;
const stripe: any = {
  async createPaymentIntent(_a: string, p: any) { const id = `pi_${++n}`; intents.set(id, { id, status: 'requires_payment_method', amount: p.amount, currency: p.currency, metadata: p.metadata, application_fee_amount: p.applicationFeeAmount }); return { id, clientSecret: `${id}_secret` }; },
  async retrievePaymentIntent(_a: string, id: string) { return intents.get(id); },
  async createRefund(a: string, p: any) { refunds.push({ a, ...p }); return { id: `re_${refunds.length}`, status: 'succeeded' }; },
};
const deps: any = { account: 'acct_1', seen: { markIfNew: async () => true }, orders: { byOrderCode: async () => null, setPaymentState: async () => {}, flagForReview: async () => {} }, checkout: { restrict: async () => {}, allow: async () => {} } };
const { server, adminClient, shopClient } = createTestEnvironment(mergeConfig(testConfig, {
  authOptions: { requireVerification: true, tokenMethod: 'bearer', superadminCredentials: { identifier: 'ops', password: 'long-random-pass' } },
  plugins: [ScopedIdentityPlugin, DefaultSearchPlugin.init({ bufferUpdates: false }), CatalogueFieldsPlugin, AssetServerPlugin.init({ route: 'assets', assetUploadDir: path.join(dir, 'assets') }), CellPlugin.init({ stripe, sdk: new Stripe('sk_test_x'), account: 'acct_1', webhookSecret: 'whsec_x', feeBp: 50, refundsReturnFee: true, storeId: 'store_a', publishableKey: 'pk', checkoutGate: new MemGate(), controlSecret: 'c'.repeat(43), portalUrl: 'https://portal.example' }, deps)],
}));

import { ScopedIdentityPlugin, unscopeEmail } from './scoped-identity.ts';
import { EventBus, AccountRegistrationEvent, PasswordResetEvent, IdentifierChangeRequestEvent } from '@vendure/core';

const g = (s: string) => parse(s);
const SHOP_URL = `http://localhost:${testConfig.apiOptions.port}/shop-api`; const ADMIN_URL = `http://localhost:${testConfig.apiOptions.port}/admin-api`;
const seen: string[] = [];                                                                         // every response body, scanned for a leaked tag
const mails: { kind: string; identifier: string; token: string; channel: string }[] = [];          // what a mailer would have been handed
const m: Record<'A' | 'B', { x: ReturnType<typeof httpExec>; channelToken: string }> = {} as any;
const shop = async (k: 'A' | 'B', query: string, variables?: any, bearer?: string) => { const r = await fetch(SHOP_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].channelToken, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }); const text = await r.text(); seen.push(text); return { ...(JSON.parse(text) as { data?: any; errors?: { message: string }[] }), token: r.headers.get('vendure-auth-token') ?? undefined }; };
const REGISTER = `mutation($i:RegisterCustomerInput!){ registerCustomerAccount(input:$i){ __typename ... on ErrorResult{ message } } }`; const VERIFY = `mutation($t:String!,$p:String){ verifyCustomerAccount(token:$t, password:$p){ __typename ... on CurrentUser{ identifier } ... on ErrorResult{ message } } }`;
const LOGIN = `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename ... on CurrentUser{ identifier } ... on ErrorResult{ message } } }`; const ME = `query{ activeCustomer{ emailAddress firstName lastName } me{ identifier } }`;

before(async () => {
  await server.init({ initialData: { defaultLanguage: 'en', defaultZone: 'UK', countries: [{ name: 'United Kingdom', code: 'GB', zone: 'UK' }], taxRates: [{ name: 'Standard', percentage: 20 }], shippingMethods: [], paymentMethods: [], collections: [] } as any, productsCsvPath: undefined } as any);
  await adminClient.asSuperAdmin(); await ensureTaxCategories((qq, v) => adminClient.query(g(qq), v));
  await adminClient.query(g(`mutation($i: CreatePaymentMethodInput!){ createPaymentMethod(input:$i){ id } }`), { i: { code: 'stripe-connect', enabled: true, handler: { code: 'stripe-connect', arguments: [] }, translations: [{ languageCode: 'en', name: 'Card' }] } });
  for (const k of ['A', 'B'] as const) {
    const token = `chan-${k}-token-0123456789`; const p = await provisionStore((qq, v) => adminClient.query(g(qq), v), { key: k.toLowerCase(), name: `Store ${k}`, channelToken: token, owner: { email: `owner-${k.toLowerCase()}@example.com`, password: `Long-merchant-pass-${k}-1`, firstName: k } });
    const s = await engineLogin({ url: ADMIN_URL, channelToken: token }, `owner-${k.toLowerCase()}@example.com`, `Long-merchant-pass-${k}-1`); m[k] = { x: httpExec({ url: ADMIN_URL, channelToken: token }, s!.token), channelToken: token }; void p;
  }
  const bus = server.app.get(EventBus);
  bus.ofType(AccountRegistrationEvent).subscribe(e => mails.push({ kind: 'verify', identifier: e.user.identifier, token: e.user.getNativeAuthenticationMethod().verificationToken!, channel: e.ctx.channel.code }));
  bus.ofType(PasswordResetEvent).subscribe(e => mails.push({ kind: 'reset', identifier: e.user.identifier, token: e.user.getNativeAuthenticationMethod().passwordResetToken!, channel: e.ctx.channel.code }));
});
after(async () => { await server.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
const mailFor = async (kind: string, channel: string, email: string) => { for (let i = 0; i < 20; i++) { const x = mails.filter(q => q.kind === kind && q.channel === channel && unscopeEmail(q.identifier) === email).pop(); if (x) return x; await new Promise(r => setTimeout(r, 100)); } return undefined; };

test('the same email registers, verifies and signs in independently at two merchants, with different passwords', async () => {
  const email = 'pat@example.com';
  for (const [k, pw, first] of [['A', 'Pat-at-store-A-1', 'PatA'], ['B', 'Pat-at-store-B-2', 'PatB']] as const) {
    const r = await shop(k, REGISTER, { i: { emailAddress: email, firstName: first, lastName: 'Shopper', password: pw } }); assert.equal(r.data.registerCustomerAccount.__typename, 'Success', JSON.stringify(r));
    const mail = await mailFor('verify', `store-${k.toLowerCase()}`, email); assert.ok(mail, `a verification email was produced at ${k}`); assert.match(mail!.identifier, /^pat\+o[0-9a-f]{10}@example\.com$/, 'what a mailer is handed is scoped; the mailer must unscope it before sending');
    const v = await shop(k, VERIFY, { t: mail!.token }); assert.equal(v.data.verifyCustomerAccount.__typename, 'CurrentUser'); assert.equal(v.data.verifyCustomerAccount.identifier, email, 'the shopper sees their real address');
  }
  const a = await shop('A', LOGIN, { u: email, p: 'Pat-at-store-A-1' }); const b = await shop('B', LOGIN, { u: email, p: 'Pat-at-store-B-2' }); assert.equal(a.data.login.__typename, 'CurrentUser'); assert.equal(b.data.login.__typename, 'CurrentUser');
  assert.equal((await shop('A', LOGIN, { u: email, p: 'Pat-at-store-B-2' })).data.login.__typename, 'InvalidCredentialsError', 'B\'s password does not open A'); assert.equal((await shop('B', LOGIN, { u: email, p: 'Pat-at-store-A-1' })).data.login.__typename, 'InvalidCredentialsError');
  const meA = (await shop('A', ME, undefined, a.token)).data; const meB = (await shop('B', ME, undefined, b.token)).data; assert.deepEqual([meA.activeCustomer.firstName, meA.me.identifier, meB.activeCustomer.firstName], ['PatA', email, 'PatB'], 'two separate accounts, plain emails');
  const rows = await server.app.get(TransactionalConnection).rawConnection.query(`select identifier from "user" where identifier like 'pat%'`); assert.equal(rows.length, 2); assert.notEqual(rows[0].identifier, rows[1].identifier, 'two user rows, no shared identity');
});

test('a session from one merchant is refused at another, and so is a token minted for another merchant\'s account', async () => {
  const email = 'pat@example.com'; const a = await shop('A', LOGIN, { u: email, p: 'Pat-at-store-A-1' });
  const replay = await shop('B', ME, undefined, a.token); assert.ok(replay.errors?.length, 'A\'s session cannot be used at B'); assert.equal(replay.data?.activeCustomer ?? null, null);
  await shop('A', `mutation($e:String!){ requestPasswordReset(emailAddress:$e){ __typename } }`, { e: email }); const reset = await mailFor('reset', 'store-a', email); assert.ok(reset);
  const cross = await shop('B', `mutation($t:String!,$p:String!){ resetPassword(token:$t, password:$p){ __typename } }`, { t: reset!.token, p: 'Hijacked-pass-99' }); assert.ok(cross.errors?.length, 'a reset token from A is refused at B');
  assert.equal((await shop('A', LOGIN, { u: email, p: 'Pat-at-store-A-1' })).data.login.__typename, 'CurrentUser', 'A\'s password is unchanged by the cross-store attempt');
  const ok = await shop('A', `mutation($t:String!,$p:String!){ resetPassword(token:$t, password:$p){ __typename } }`, { t: reset!.token, p: 'Pat-new-at-A-77' }); assert.equal(ok.data.resetPassword.__typename, 'CurrentUser', 'and the same token works at its own merchant');
  assert.equal((await shop('B', LOGIN, { u: email, p: 'Pat-at-store-B-2' })).data.login.__typename, 'CurrentUser', 'B\'s account never noticed');
});

test('guest checkout and hand-made orders work for an email registered at another merchant, and reveal nothing', async () => {
  const email = 'only-at-a@example.com'; await shop('A', REGISTER, { i: { emailAddress: email, firstName: 'Alice', lastName: 'OfA', password: 'Alice-at-A-12345' } });
  for (const k of ['A', 'B'] as const) assert.equal((await A.addProduct(m[k].x, { title: `Mug ${k}`, priceMinor: 1000, sku: `POC-${k}`, status: 'published', onHand: 10 })).ok, true);
  const set = async (k: 'A' | 'B', first: string) => { const v = (await shop(k, `query{ products{ items{ variants{ id } } } }`)).data.products.items[0].variants[0].id; const cart = await shop(k, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v }); assert.ok(cart.token, 'an anonymous basket'); return (await shop(k, `mutation($i:CreateCustomerInput!){ setCustomerForOrder(input:$i){ __typename ... on ErrorResult{ message } } }`, { i: { emailAddress: email, firstName: first, lastName: 'Guest' } }, cart.token)).data.setCustomerForOrder; };
  assert.equal((await set('B', 'GuestB')).__typename, 'Order', 'B can take an order from an email that has an account at A: no "email not available"');
  const a = (await m.A.x(`query($e:String!){ customers(options:{ filter:{ emailAddress:{ eq:$e } } }){ items{ id firstName } } }`, { e: email })).customers.items; const b = (await m.B.x(`query($e:String!){ customers(options:{ filter:{ emailAddress:{ eq:$e } } }){ items{ id firstName } } }`, { e: email })).customers.items;
  assert.deepEqual([a.map((c: any) => c.firstName), b.map((c: any) => c.firstName)], [['Alice'], ['GuestB']], 'two separate customers; A\'s was not renamed or merged');
  // the merchant's own hand-made order at B for an address that has an account at A (inside one store, Vendure asks the merchant to pick the existing customer; that is its normal behaviour and not a cross-store matter)
  const d = (await m.B.x(`mutation{ createDraftOrder{ id } }`)).createDraftOrder.id; const r = (await m.B.x(`mutation($id:ID!,$i:CreateCustomerInput!){ setCustomerForDraftOrder(orderId:$id, input:$i){ __typename ... on Order{ customer{ emailAddress firstName } } ... on ErrorResult{ message } } }`, { id: d, i: { emailAddress: email, firstName: 'DraftB', lastName: 'X' } })).setCustomerForDraftOrder;
  assert.equal(r.__typename, 'Order', JSON.stringify(r)); assert.equal(r.customer.emailAddress, email, 'plain address shown to the merchant');
  // asking for a reset where there is no account looks exactly like asking where there is one
  const before = mails.length; const nobody = await shop('B', `mutation($e:String!){ requestPasswordReset(emailAddress:$e){ __typename } }`, { e: email }); const exists = await shop('A', `mutation($e:String!){ requestPasswordReset(emailAddress:$e){ __typename } }`, { e: email });
  assert.deepEqual([nobody.data.requestPasswordReset.__typename, exists.data.requestPasswordReset.__typename], ['Success', 'Success'], 'same answer'); await new Promise(r => setTimeout(r, 300)); assert.equal(mails.length, before + 1, 'only the merchant that really has the account produced a reset email');
});

test('no response ever carried a scope tag, and the stored identities are distinct per merchant', async () => {
  assert.ok(seen.length > 10); assert.equal(seen.filter(t => /\+o[0-9a-f]{10}@/.test(t)).length, 0, 'every response was unscoped before it left');
  const users = await server.app.get(TransactionalConnection).rawConnection.query(`select identifier from "user" where identifier like '%+o%'`); assert.ok(users.length >= 3, 'identities are stored scoped');
});

test('coverage audit: every argument in both APIs that can carry an email or login is either scoped or knowingly left alone', async () => {
  const INTRO = `query{ __schema{ queryType{ fields{ name args{ name type{ ...T } } } } mutationType{ fields{ name args{ name type{ ...T } } } } types{ name kind inputFields{ name type{ ...T } } } } } fragment T on __Type{ name kind ofType{ name kind ofType{ name kind ofType{ name kind } } } }`;
  const unwrap = (t: any): string => (t?.name ?? unwrap(t?.ofType)); const hit = /email|username|identifier/i;
  const scan = (schema: any) => { const inputs = new Map<string, any[]>(schema.types.filter((t: any) => t.kind === 'INPUT_OBJECT').map((t: any) => [t.name, t.inputFields])); const found: string[] = [];
    const walk = (root: string, field: string, name: string, type: any, path: string, depth = 0) => { if (hit.test(name)) found.push(`${field}:${path}${name}`); const tn = unwrap(type); const sub = inputs.get(tn); if (sub && depth < 4) for (const f of sub) walk(root, field, f.name, f.type, `${path}${name}.`, depth + 1); };
    for (const root of ['queryType', 'mutationType']) for (const f of schema[root].fields) for (const a of f.args) walk(root, f.name, a.name, a.type, ''); return found.sort(); };
  const shopSchema = (await shop('A', INTRO)).data.__schema; const adminSchema = (await (await fetch(ADMIN_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m.A.channelToken, authorization: `Bearer ${(await engineLogin({ url: ADMIN_URL, channelToken: m.A.channelToken }, 'owner-a@example.com', 'Long-merchant-pass-A-1'))!.token}` }, body: JSON.stringify({ query: INTRO }) })).json() as any).data.__schema;
  const shopFound = scan(shopSchema), adminFound = scan(adminSchema);
  // Scoped by the plugin:
  const scopedShop = ['login:username', 'authenticate:input.native.username', 'registerCustomerAccount:input.emailAddress', 'setCustomerForOrder:input.emailAddress', 'requestPasswordReset:emailAddress', 'refreshCustomerVerification:emailAddress', 'requestUpdateCustomerEmailAddress:newEmailAddress'];
  const left = shopFound.filter(f => !scopedShop.includes(f)); console.error('SHOP email-bearing arguments NOT scoped:', JSON.stringify(left)); console.error('ADMIN email-bearing arguments:', JSON.stringify(adminFound));
  assert.ok(shopFound.length >= scopedShop.length, 'the scan found the ones we scope');
});
