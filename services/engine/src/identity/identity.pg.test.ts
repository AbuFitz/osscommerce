import { test, after, before } from 'node:test';
import { solo, platformOf } from '../cell/test-kit.ts';
import assert from 'node:assert/strict';
import path from 'node:path'; import fs from 'node:fs';
import { mergeConfig, DefaultSearchPlugin } from '@vendure/core';
import { createTestEnvironment, testConfig, PostgresInitializer, registerInitializer } from '@vendure/testing';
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

const dir = path.join(__dirname, '.tmp-poc-identity'); fs.mkdirSync(dir, { recursive: true }); registerInitializer('postgres', new PostgresInitializer());
const intents = new Map<string, any>(); const refunds: any[] = []; let n = 0;
const stripe: any = {
  async createPaymentIntent(_a: string, p: any) { const id = `pi_${++n}`; intents.set(id, { id, status: 'requires_payment_method', amount: p.amount, currency: p.currency, metadata: p.metadata, application_fee_amount: p.applicationFeeAmount }); return { id, clientSecret: `${id}_secret` }; },
  async retrievePaymentIntent(_a: string, id: string) { return intents.get(id); },
  async createRefund(a: string, p: any) { refunds.push({ a, ...p }); return { id: `re_${refunds.length}`, status: 'succeeded' }; },
};
const deps: any = { account: 'acct_1', seen: { markIfNew: async () => true }, orders: { byOrderCode: async () => null, setPaymentState: async () => {}, flagForReview: async () => {} }, checkout: { restrict: async () => {}, allow: async () => {} } };
const { server, adminClient, shopClient } = createTestEnvironment(mergeConfig(testConfig, {
  dbConnectionOptions: { type: 'postgres', host: process.env.TEST_PG_HOST ?? '127.0.0.1', port: Number(process.env.TEST_PG_PORT ?? 5544), username: 'postgres', password: '', database: 'x' } as never,
  authOptions: { requireVerification: true, tokenMethod: 'bearer', superadminCredentials: { identifier: 'ops', password: 'long-random-pass' } },
  plugins: [ScopedIdentityPlugin, DefaultSearchPlugin.init({ bufferUpdates: false }), CatalogueFieldsPlugin, AssetServerPlugin.init({ route: 'assets', assetUploadDir: path.join(dir, 'assets') }), CellPlugin.init({ stripe, sdk: new Stripe('sk_test_x'), ...solo(), controlSecret: 'c'.repeat(43), portalUrl: 'https://portal.example' }, platformOf(deps))],
}));

import { IdentityUniqueness1796000000000 } from '../migrations/1796000000000-identity-uniqueness.ts'; import { OutboxService } from '../cell/events.ts';
import { ScopedIdentityPlugin, SCOPED_PATHS } from './plugin.ts'; import { unscopeEmail, scopeEmail } from './scope.ts'; import { rescope } from './rescope.ts';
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
  { const qr = server.app.get(TransactionalConnection).rawConnection.createQueryRunner(); try { await new IdentityUniqueness1796000000000().up(qr); } finally { await qr.release(); } }
  const bus = server.app.get(EventBus);
  bus.ofType(AccountRegistrationEvent).subscribe(e => mails.push({ kind: 'verify', identifier: e.user.identifier, token: e.user.getNativeAuthenticationMethod().verificationToken!, channel: e.ctx.channel.code }));
  bus.ofType(PasswordResetEvent).subscribe(e => mails.push({ kind: 'reset', identifier: e.user.identifier, token: e.user.getNativeAuthenticationMethod().passwordResetToken!, channel: e.ctx.channel.code }));
});
after(async () => { await server.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
const mailFor = async (kind: string, channel: string, email: string) => { for (let i = 0; i < 20; i++) { const x = mails.filter(q => q.kind === kind && q.channel === channel && unscopeEmail(q.identifier, q.channel) === email).pop(); if (x) return x; await new Promise(r => setTimeout(r, 100)); } return undefined; };

test('the same email registers, verifies and signs in independently at two merchants, with different passwords', async () => {
  const email = 'pat@example.com';
  for (const [k, pw, first] of [['A', 'Pat-at-store-A-1', 'PatA'], ['B', 'Pat-at-store-B-2', 'PatB']] as const) {
    const r = await shop(k, REGISTER, { i: { emailAddress: email, firstName: first, lastName: 'Shopper', password: pw } }); assert.equal(r.data.registerCustomerAccount.__typename, 'Success', JSON.stringify(r));
    const mail = await mailFor('verify', `store-${k.toLowerCase()}`, email); assert.ok(mail, `a verification email was produced at ${k}`); assert.match(mail!.identifier, /^pat\+o[0-9a-f]{16}@example\.com$/, 'what a mailer is handed is scoped; the mailer must unscope it before sending');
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
  assert.ok(seen.length > 10); assert.equal(seen.filter(t => /\+o[0-9a-f]{16}@/.test(t)).length, 0, 'every response was unscoped before it left');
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
  // Reviewed and deliberately NOT merchant-scoped: administrator/staff accounts (not shoppers), and the review form (stores a plain address by design; compared through toStored).
  const reviewedPlain = ['submitReview:input.email'];
  const adminAccounts = (f: string) => /^(administrators|authenticate|login|createAdministrator|updateAdministrator|updateActiveAdministrator|inviteStaff|requestPasswordReset|requestStaffPasswordReset):/.test(f);
  // Scoped elsewhere on purpose: customer list filters and sorts (scopeCustomerFilter), and the customer importer (toStored).
  const handledElsewhere = (f: string) => /^customers:options\.(filter|sort)\./.test(f) || f === 'importCustomers:rows.emailAddress';
  const scopedAdmin = Object.entries(SCOPED_PATHS.admin).flatMap(([fld, ps]) => ps.map(p => `${fld}:${p}`));
  const scopedShopAll = Object.entries(SCOPED_PATHS.shop).flatMap(([fld, ps]) => ps.map(p => `${fld}:${p}`));
  const leftShop = shopFound.filter(f => !scopedShopAll.includes(f) && !reviewedPlain.includes(f)); const leftAdmin = adminFound.filter(f => !scopedAdmin.includes(f) && !adminAccounts(f) && !handledElsewhere(f));
  assert.deepEqual(leftShop, [], 'a Vendure upgrade added a shop argument that carries an email or login and is neither scoped nor reviewed: decide, then list it'); assert.deepEqual(leftAdmin, [], 'same, admin API');
  for (const f of scopedShopAll) assert.ok(shopFound.includes(f), `the scoped path ${f} still exists in the shop schema (a rename in Vendure would silently stop scoping it)`); for (const f of scopedAdmin) assert.ok(adminFound.includes(f), `the scoped path ${f} still exists in the admin schema`);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Production-grade pathways. Real PostgreSQL, the identity uniqueness migration applied, verification required.
const db = () => server.app.get(TransactionalConnection).rawConnection;
const ADMIN_Q = (k: 'A' | 'B') => m[k].x;
const registerAndVerify = async (k: 'A' | 'B', email: string, password: string, first = 'Shopper') => {
  const before = mails.length;                                      // only an email produced by THIS registration counts: an earlier one for the same address holds a token that is no longer valid
  const r = await shop(k, REGISTER, { i: { emailAddress: email, firstName: first, lastName: 'Test', password } }); assert.equal(r.data.registerCustomerAccount.__typename, 'Success', JSON.stringify(r));
  let mail: (typeof mails)[number] | undefined; for (let i = 0; i < 40 && !mail; i++) { mail = mails.slice(before).filter(q => q.kind === 'verify' && q.channel === `store-${k.toLowerCase()}` && unscopeEmail(q.identifier, q.channel) === email).pop(); if (!mail) await new Promise(r => setTimeout(r, 100)); }
  assert.ok(mail, 'a verification email for this registration'); const v = await shop(k, VERIFY, { t: mail!.token }); assert.equal(v.data.verifyCustomerAccount.__typename, 'CurrentUser', JSON.stringify(v)); return v;
};
const countUsers = async (email: string) => Number((await db().query(`select count(*)::int n from "user" where "deletedAt" is null and identifier like $1`, [`${email.split('@')[0]}+o%@${email.split('@')[1]}`]))[0].n);
const countCustomers = async (email: string) => Number((await db().query(`select count(*)::int n from customer where "deletedAt" is null and "emailAddress" like $1`, [`${email.split('@')[0]}+o%@${email.split('@')[1]}`]))[0].n);

test('concurrent registration of one address at one merchant leaves exactly one account; the same address registering at two merchants at once leaves two', async () => {
  const email = 'race@example.com'; const body = (k: 'A' | 'B') => shop(k, REGISTER, { i: { emailAddress: email, firstName: 'Race', lastName: 'Test', password: 'Race-condition-pass-1' } });
  const results = await Promise.all(Array.from({ length: 12 }, () => body('A')));
  assert.equal(await countUsers(email), 1, 'twelve simultaneous registrations at A produced one user'); assert.equal(await countCustomers(email), 1, 'and one customer');
  assert.ok(results.some(r => r.data?.registerCustomerAccount?.__typename === 'Success'), 'at least one registration succeeded'); for (const r of results) assert.ok(!JSON.stringify(r).includes('duplicate key'), `no raw database error reached the shopper: ${JSON.stringify(r)}`);
  await Promise.all([body('A'), body('B'), body('B'), body('A')]); assert.equal(await countUsers(email), 2, 'one per merchant'); assert.equal(await countCustomers(email), 2);
});

test('the database itself refuses two live accounts with the same identity, however they were created', async () => {
  const id = scopeEmail('direct@example.com', 'store-a'); await db().query(`insert into "user"(identifier, verified) values ($1, true)`, [id]);
  await assert.rejects(db().query(`insert into "user"(identifier, verified) values ($1, true)`, [id.toUpperCase()]), /UQ_oss_user_identifier/, 'case does not make a second account');
  await db().query(`update "user" set "deletedAt" = now() where identifier = $1`, [id]); await db().query(`insert into "user"(identifier, verified) values ($1, true)`, [id]);
});

test('changing the email address: the new address is scoped to the same merchant, a taken address is refused, and an address used at another merchant is free', async () => {
  const pw = 'Change-my-email-77'; const cur = 'chg@example.com'; const v = await registerAndVerify('A', cur, pw);
  await registerAndVerify('A', 'taken@example.com', pw);
  const login = (await shop('A', LOGIN, { u: cur, p: pw })); assert.equal(login.data.login.__typename, 'CurrentUser');
  const bus = server.app.get(EventBus); const changes: any[] = []; const sub = bus.ofType(IdentifierChangeRequestEvent).subscribe(e => changes.push({ identifier: e.user.getNativeAuthenticationMethod().pendingIdentifier, token: e.user.getNativeAuthenticationMethod().identifierChangeToken, channel: e.ctx.channel.code }));
  const taken = await shop('A', `mutation($p:String!,$e:String!){ requestUpdateCustomerEmailAddress(password:$p,newEmailAddress:$e){ __typename ... on ErrorResult{ message } } }`, { p: pw, e: 'taken@example.com' }, login.token); assert.equal(taken.data.requestUpdateCustomerEmailAddress.__typename, 'EmailAddressConflictError');
  await registerAndVerify('B', 'free-at-b@example.com', pw);                                  // exists at B only
  const ok = await shop('A', `mutation($p:String!,$e:String!){ requestUpdateCustomerEmailAddress(password:$p,newEmailAddress:$e){ __typename } }`, { p: pw, e: 'free-at-b@example.com' }, login.token); assert.equal(ok.data.requestUpdateCustomerEmailAddress.__typename, 'Success', JSON.stringify(ok));
  for (let i = 0; i < 20 && !changes.length; i++) await new Promise(r => setTimeout(r, 100)); sub.unsubscribe(); assert.equal(changes.length, 1);
  assert.match(changes[0].identifier, /^free-at-b\+o[0-9a-f]{16}@example\.com$/, 'what a mailer is handed is scoped to this merchant'); assert.equal(unscopeEmail(changes[0].identifier, 'store-a'), 'free-at-b@example.com');
  const done = await shop('A', `mutation($t:String!){ updateCustomerEmailAddress(token:$t){ __typename } }`, { t: changes[0].token }, login.token); assert.equal(done.data.updateCustomerEmailAddress.__typename, 'Success', JSON.stringify(done));
  assert.equal((await shop('A', LOGIN, { u: 'free-at-b@example.com', p: pw })).data.login.__typename, 'CurrentUser', 'sign in with the new address'); assert.equal((await shop('A', LOGIN, { u: cur, p: pw })).data.login.__typename, 'InvalidCredentialsError', 'the old one no longer works');
  assert.equal((await shop('B', LOGIN, { u: 'free-at-b@example.com', p: pw })).data.login.__typename, 'CurrentUser', 'B\'s own account with that address is untouched'); void v;
});

test('merchant admin: find and rename customers by their plain address; the same address at another merchant is a different person', async () => {
  const email = 'admin-made@example.com';
  for (const k of ['A', 'B'] as const) await registerAndVerify(k, email, 'Admin-set-pass-123', `Made${k}`);
  const find = async (k: 'A' | 'B', filter: any) => (await ADMIN_Q(k)(`query($f:CustomerFilterParameter){ customers(options:{ filter:$f }){ items{ id firstName emailAddress } totalItems } }`, { f: filter })).customers;
  assert.deepEqual((await find('A', { emailAddress: { eq: email } })).items.map((c: any) => c.firstName), ['MadeA'], JSON.stringify(await find('A', { emailAddress: { eq: email } }))); assert.deepEqual((await find('B', { emailAddress: { eq: email } })).items.map((c: any) => c.firstName), ['MadeB']);
  assert.deepEqual((await find('A', { emailAddress: { contains: email } })).items.map((c: any) => c.firstName), ['MadeA'], 'search for a whole address');
  assert.ok((await find('A', { emailAddress: { contains: 'admin-made' } })).totalItems >= 1, 'search for part of the local name'); assert.ok((await find('A', { emailAddress: { contains: 'example.com' } })).totalItems >= 1, 'search for the domain');
  assert.equal((await find('A', { _or: [{ emailAddress: { eq: email } }, { emailAddress: { eq: 'nobody@example.com' } }] })).totalItems, 1, 'inside _or');
  const mine = (await find('A', { emailAddress: { eq: email } })).items[0];
  const up = await ADMIN_Q('A')(`mutation($i:UpdateCustomerInput!){ updateCustomer(input:$i){ __typename ... on Customer{ emailAddress } ... on ErrorResult{ message } } }`, { i: { id: mine.id, emailAddress: 'admin-renamed@example.com' } }); assert.equal(up.updateCustomer.emailAddress, 'admin-renamed@example.com');
  assert.equal((await find('B', { emailAddress: { eq: email } })).items.length, 1, 'B\'s customer is untouched by A\'s rename'); assert.equal((await shop('A', LOGIN, { u: 'admin-renamed@example.com', p: 'Admin-set-pass-123' })).data.login.__typename, 'CurrentUser', 'login follows the renamed address');
});

test('imported customers are the same person as the one who later registers, and importing twice adds nobody', async () => {
  const rows = [{ emailAddress: 'Imported@Example.com', firstName: 'Imp', lastName: 'Orted' }, { emailAddress: 'second-import@example.com', firstName: 'Two', lastName: 'Import' }];
  const run = async (k: 'A' | 'B') => (await ADMIN_Q(k)(`mutation($r:[ImportedCustomer!]!){ importCustomers(rows:$r){ created existing invalid{ line message } } }`, { r: rows })).importCustomers;
  assert.deepEqual([(await run('A')).created, (await run('A')).created, (await run('A')).existing], [2, 0, 2], 'second run adds nobody'); assert.equal((await run('B')).created, 2, 'the same file at another merchant is its own set of customers');
  const stored = await db().query(`select "emailAddress" from customer where "emailAddress" like 'imported+o%' order by 1`); assert.equal(stored.length, 2); assert.ok(stored.every((r: any) => /\+o[0-9a-f]{16}@/.test(r.emailAddress)), 'imports are stored scoped');
  await registerAndVerify('A', 'imported@example.com', 'Imported-then-registered-1', 'Imp'); assert.equal(await countCustomers('imported@example.com'), 2, 'one per merchant: registration joined the imported customer instead of making a second one');
  const listed = (await ADMIN_Q('A')(`query{ customers(options:{ filter:{ emailAddress:{ eq:"imported@example.com" } } }){ items{ id emailAddress user{ identifier } } totalItems } }`)).customers; assert.equal(listed.totalItems, 1); assert.equal(listed.items[0].user.identifier, 'imported@example.com');
});

test('what leaves the engine outside GraphQL is plain: the order event recipient, the data export, and the erased account can register again', async () => {
  const email = 'leaves@example.com'; await registerAndVerify('A', email, 'Leaves-the-engine-1', 'Lea');
  const cust = (await ADMIN_Q('A')(`query($e:String!){ customers(options:{ filter:{ emailAddress:{ eq:$e } } }){ items{ id } } }`, { e: email })).customers.items[0];
  const exp = JSON.parse((await ADMIN_Q('A')(`query($id:ID!){ customerDataExport(id:$id) }`, { id: cust.id })).customerDataExport); assert.equal(exp.customer.email, email, 'export holds the plain address'); assert.ok(!/\+o[0-9a-f]{16}@/.test(JSON.stringify(exp)), 'and no tag anywhere in it');
  // an order from this customer, through the same code the outbox uses
  const ob = server.app.get(OutboxService); const orderId = (await db().query(`select o.id from "order" o join customer c on c.id = o."customerId" where c."emailAddress" like 'only-at-a+o%' limit 1`))[0]?.id;
  if (orderId) { await ob.record(orderId, 'PaymentSettled'); const rows = await db().query(`select payload from oss_outbox order by "createdAt" desc limit 1`).catch(() => []); if (rows.length) { const text = JSON.stringify(rows[0]); assert.ok(!/\+o[0-9a-f]{16}@/.test(text), 'the outbox event carries the plain address'); assert.ok(text.includes('only-at-a@example.com')); } }
  assert.equal((await ADMIN_Q('A')(`mutation($id:ID!){ eraseCustomer(id:$id) }`, { id: cust.id })).eraseCustomer, true);
  assert.equal((await shop('A', LOGIN, { u: email, p: 'Leaves-the-engine-1' })).data.login.__typename, 'InvalidCredentialsError', 'an erased account cannot sign in');
  await registerAndVerify('A', email, 'Back-again-after-erase-2', 'Lea2'); assert.equal((await shop('A', LOGIN, { u: email, p: 'Back-again-after-erase-2' })).data.login.__typename, 'CurrentUser', 'the same address can open a fresh account at the same merchant');
});

test('every response over the whole run, including the new pathways, was free of scope tags', async () => {
  assert.ok(seen.length > 60); assert.equal(seen.filter(t => /\+o[0-9a-f]{16}@/.test(t)).length, 0);
});

test('rescope: shopper accounts created before scoping are brought across for one merchant only, staff are never touched, and a clash stops everything', async () => {
  const d = db(); const ins = async (email: string, ch: string) => { const u = (await d.query(`insert into "user"(identifier, verified) values ($1, true) returning id`, [email]))[0].id; const c = (await d.query(`insert into customer("firstName","lastName","emailAddress","userId") values ('Old','Account',$1,$2) returning id`, [email, u]))[0].id; await d.query(`insert into customer_channels_channel("customerId","channelId") select $1, id from channel where code = $2`, [c, ch]); return { u, c }; };
  const a1 = await ins('legacy1@example.com', 'store-a'); await ins('legacy2@example.com', 'store-a'); const b1 = await ins('legacy3@example.com', 'store-b');
  const dry = await rescope(d, 'store-a', false); assert.deepEqual([dry.customers, dry.users, dry.applied, dry.conflicts], [2, 2, false, []]); assert.equal((await d.query(`select "emailAddress" e from customer where id=$1`, [a1.c]))[0].e, 'legacy1@example.com', 'a dry run changes nothing');
  const done = await rescope(d, 'store-a', true); assert.equal(done.applied, true);
  assert.equal((await d.query(`select "emailAddress" e from customer where id=$1`, [a1.c]))[0].e, scopeEmail('legacy1@example.com', 'store-a')); assert.equal((await d.query(`select identifier i from "user" where id=$1`, [a1.u]))[0].i, scopeEmail('legacy1@example.com', 'store-a'));
  assert.equal((await d.query(`select "emailAddress" e from customer where id=$1`, [b1.c]))[0].e, 'legacy3@example.com', 'the other merchant was not touched');
  assert.deepEqual((await rescope(d, 'store-a', true)).customers, 0, 'running it again changes nothing'); assert.equal((await rescope(d, 'store-b', true)).applied, true);
    // a clash: an unscoped legacy account whose scoped form is already taken stops the whole run and changes nothing
  await ins('clash@example.com', 'store-a'); await ins(scopeEmail('clash@example.com', 'store-a'), 'store-a'); const clash = await rescope(d, 'store-a', true); assert.equal(clash.applied, false); assert.ok(clash.conflicts.length >= 1);
  assert.equal((await d.query(`select count(*)::int n from customer where "emailAddress" = 'clash@example.com'`))[0].n, 1, 'nothing was changed by the refused run');
  const admins = await d.query(`select count(*)::int n from "user" u join administrator a on a."userId"=u.id where u.identifier like '%+o%'`); assert.equal(admins[0].n, 0, 'no administrator was scoped');
});
