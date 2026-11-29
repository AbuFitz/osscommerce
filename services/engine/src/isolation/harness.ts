import path from 'node:path'; import fs from 'node:fs';
import { mergeConfig, DefaultSearchPlugin, DefaultJobQueuePlugin, TransactionalConnection, RequestContext, RequestContextService, User } from '@vendure/core';
import { DefaultSchedulerPlugin } from '@vendure/core';
import { createTestEnvironment, testConfig, PostgresInitializer, registerInitializer } from '@vendure/testing';
import { parse } from 'graphql';
import Stripe from 'stripe';
import { AssetServerPlugin } from '@vendure/asset-server-plugin';
import { CatalogueFieldsPlugin } from '../cell/catalogue-fields.ts';
import { PackRefillPlugin } from '../cell/pack-refill.ts';
import { CellPlugin, vendureWebhookPlatform } from '../cell/plugin.ts';
import { DbGates, DbMerchants } from '../cell/merchants.ts';
import { ScopedIdentityPlugin } from '../identity/plugin.ts';
import { engineLogin, httpExec } from '../../../../apps/portal/src/lib/engine/exec.ts';
import * as A from '../../../../apps/portal/src/lib/engine/adapter.ts';
import { ensureTaxCategories } from '../../../../apps/portal/src/lib/engine/catalogue.ts';
import { provisionStore } from '../cell/provision-store.ts';
import type { PaymentIntentLite, StripePort } from '../cell/stripe-port.ts';

/**
 * One shared engine on real PostgreSQL with the production plugin set (identity scoping, per-merchant payments, durable job queue, scheduler, search) and two provisioned merchants, A and B.
 * Every isolation suite starts from this, so they all exercise the same configuration a shared cell runs. Only Stripe is a model.
 */
export type Who = 'A' | 'B';
export interface Merchant { token: string; channelId: string; channelCode: string; storeId: string; account: string; ownerEmail: string; ownerPassword: string; x: ReturnType<typeof httpExec> }

/** Uses an existing database as it is: no drop, no schema sync, no population. For booting an engine on a database a migration has just filled. */
class KeepDatabase extends PostgresInitializer { constructor(private name: string) { super(); } async init(_file: string, o: any) { o.database = this.name; o.synchronize = false; (this as any).client = await (this as any).getPostgresConnection({ ...o, database: 'postgres' }); return o; } async populate(fn: () => Promise<void>) { /* already populated */ void fn; } }
export function twoMerchantEngine(testFile: string, opts: { limits?: { maxConcurrent: number; ratePerSecond: number }; attachTo?: string; port?: number } = {}) {
  const dir = path.join(path.dirname(testFile), `.tmp-${path.basename(testFile).replace(/\W/g, '_')}`); fs.mkdirSync(dir, { recursive: true }); registerInitializer('postgres', opts.attachTo ? new KeepDatabase(opts.attachTo) : new PostgresInitializer());
  const intents = new Map<string, PaymentIntentLite & { account: string }>(); let n = 0;
  const stripe: StripePort = {
    async createPaymentIntent(account, p) { const id = `pi_${++n}`; intents.set(id, { id, account, status: 'requires_payment_method', amount: p.amount, currency: p.currency, metadata: p.metadata }); return { id, clientSecret: `${id}_secret` }; },
    async retrievePaymentIntent(account, id) { const i = intents.get(id); if (!i || i.account !== account) throw new Error(`No such payment_intent: ${id}`); return i; },
    async createRefund(account, p) { return { id: `re_${++n}`, status: 'succeeded' }; },
  };
  const raw = () => env.server.app.get(TransactionalConnection).rawConnection;
  const merchants = new DbMerchants(() => env.server.app.get(TransactionalConnection), 0); const gates = new DbGates((q, p) => raw().query(q, p));
  let opCtx!: RequestContext; const markIfNew = async (account: string, id: string) => (await raw().query(`insert into oss_processed_event (account, event_id) values ($1, $2) on conflict do nothing returning event_id`, [account, id])).length > 0;
  const CONTROL = 'c'.repeat(43);
  const env = createTestEnvironment(mergeConfig(testConfig, {
    ...(opts.port ? { apiOptions: { port: opts.port } } : {}),
    dbConnectionOptions: { type: 'postgres', host: process.env.TEST_PG_HOST ?? '127.0.0.1', port: Number(process.env.TEST_PG_PORT ?? 5544), username: 'postgres', password: '', database: 'x' } as never,
    authOptions: { requireVerification: false, tokenMethod: 'bearer', superadminCredentials: { identifier: 'ops', password: 'long-random-pass' } },
    plugins: [ScopedIdentityPlugin, DefaultSearchPlugin.init({ bufferUpdates: false }), DefaultJobQueuePlugin.init({ useDatabaseForBuffer: true, pollInterval: 200 }), DefaultSchedulerPlugin.init(), PackRefillPlugin, CatalogueFieldsPlugin,
      AssetServerPlugin.init({ route: 'assets', assetUploadDir: path.join(dir, 'assets') }),
      CellPlugin.init({ stripe, sdk: new Stripe('sk_test_x'), webhookSecrets: ['whsec_test_platform'], merchants, gates, sharedCell: true, controlSecret: CONTROL, upsertMerchant: async (b: { storeId: string; channelCode: string; account: string | null; publishableKey: string }) => { const ch = (await raw().query('select id from channel where code = $1', [b.channelCode]))[0]; if (!ch) throw new Error('No channel has that code on this cell.'); await merchants.upsert({ storeId: b.storeId, channelId: String(ch.id), account: b.account, publishableKey: b.publishableKey }); }, ...(opts.limits ? { limits: { ...opts.limits, exemptTokens: [testConfig.defaultChannelToken as string] }, metricsSnapshot: async (d: any) => ({ cell: 'test', at: new Date().toISOString(), process: { cpuSeconds: 0, wallSeconds: 1, memoryBytes: process.memoryUsage().rss, uptimeSeconds: 1 }, db: { connections: 0, idle: 0, waiting: 0, sizeBytes: null }, queue: { pending: 0, failed: 0 }, latencyP95Ms: d.p95Ms, errorRate: d.errorRate, windowSeconds: d.windowSeconds, merchants: Object.entries(d.merchants).map(([t, u]: any) => ({ storeId: t === m.A?.token ? m.A.storeId : t === m.B?.token ? m.B.storeId : 'unknown', ...u })) }) } : {}), portalUrl: 'https://portal.example' },
        vendureWebhookPlatform({ merchants, conn: () => env.server.app.get(TransactionalConnection), markIfNew, gates, ctx: () => opCtx }))],
  }));
  const g = (s: string) => parse(s);
  const BASE = `http://localhost:${testConfig.apiOptions.port}`; const SHOP_URL = `${BASE}/shop-api`; const ADMIN_URL = `${BASE}/admin-api`;
  const m = {} as Record<Who, Merchant>;
  const shopRaw = async (token: string | null, query: string, variables?: any, bearer?: string) => { const r = await fetch(SHOP_URL, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'vendure-token': token } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }); const j = await r.json() as { data?: any; errors?: { message: string }[] }; return { ...j, token: r.headers.get('vendure-auth-token') ?? undefined }; };
  const shop = (k: Who, query: string, variables?: any, bearer?: string) => shopRaw(m[k].token, query, variables, bearer);
  const adminRaw = async (token: string | null, bearer: string | undefined, query: string, variables?: any) => { const r = await fetch(ADMIN_URL, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'vendure-token': token } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }); return await r.json() as { data?: any; errors?: { message: string; extensions?: any }[] }; };
  let operatorToken = '';
  async function start() {
    await env.server.init({ initialData: { defaultLanguage: 'en', defaultZone: 'UK', countries: [{ name: 'United Kingdom', code: 'GB', zone: 'UK' }], taxRates: [{ name: 'Standard', percentage: 20 }], shippingMethods: [], paymentMethods: [], collections: [] } as any, productsCsvPath: path.join(path.dirname(testFile), '../../proofs/products.csv'), customerCount: 0 });
    await raw().query(`create table if not exists oss_processed_event (account text not null, event_id text not null, seen_at timestamptz not null default now(), primary key (account, event_id)); create table if not exists oss_cell_state (key text primary key, value jsonb not null, updated_at timestamptz not null default now());`);
    const rcs = env.server.app.get(RequestContextService); const user = await raw().getRepository(User).findOne({ where: { identifier: 'ops' }, relations: ['roles', 'roles.channels'] }); opCtx = await rcs.create({ apiType: 'admin', ...(user ? { user } : {}) });
    await env.adminClient.asSuperAdmin(); await ensureTaxCategories((qq, v) => env.adminClient.query(g(qq), v));
    await env.adminClient.query(g(`mutation($i: CreatePaymentMethodInput!){ createPaymentMethod(input:$i){ id } }`), { i: { code: 'stripe-connect', enabled: true, handler: { code: 'stripe-connect', arguments: [] }, translations: [{ languageCode: 'en', name: 'Card' }] } });
    for (const k of ['A', 'B'] as const) {
      const token = `iso-${k}-token-0123456789`; const email = `owner-${k.toLowerCase()}@example.com`; const password = `Long-merchant-pass-${k}-1`;
      const p = await provisionStore((qq, v) => env.adminClient.query(g(qq), v), { key: k.toLowerCase(), name: `Store ${k}`, channelToken: token, owner: { email, password } });
      const channelId = String(p.channelId).replace(/^T_/, ''); await merchants.upsert({ storeId: `store_${k.toLowerCase()}`, channelId, account: `acct_merchant${k}`, publishableKey: `pk_${k}` });
      const s = await engineLogin({ url: ADMIN_URL, channelToken: token }, email, password);
      m[k] = { token, channelId, channelCode: `store-${k.toLowerCase()}`, storeId: `store_${k.toLowerCase()}`, account: `acct_merchant${k}`, ownerEmail: email, ownerPassword: password, x: httpExec({ url: ADMIN_URL, channelToken: token }, s!.token) };
    }
    const op = await fetch(ADMIN_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: `mutation{ login(username:"ops", password:"long-random-pass"){ __typename } }` }) }); operatorToken = op.headers.get('vendure-auth-token')!;
  }
  /** Boots on an attached database whose merchants already exist; logs the named merchants in and registers them in the cell's directory. */
  async function attach(keys: Who[], merchantRows: Record<string, { storeId: string; account: string; publishableKey: string }>) {
    await env.server.init({ initialData: {} as any, productsCsvPath: path.join(path.dirname(testFile), '../../proofs/products.csv'), customerCount: 0 });
    const rcs = env.server.app.get(RequestContextService); const user = await raw().getRepository(User).findOne({ where: { identifier: 'ops' }, relations: ['roles', 'roles.channels'] }); opCtx = await rcs.create({ apiType: 'admin', ...(user ? { user } : {}) });
    for (const k of keys) {
      const token = `iso-${k}-token-0123456789`; const email = `owner-${k.toLowerCase()}@example.com`; const password = `Long-merchant-pass-${k}-1`; const ch = (await raw().query(`select id, code from channel where token = $1`, [token]))[0]; const row = merchantRows[k];
      await merchants.upsert({ storeId: row.storeId, channelId: String(ch.id), account: row.account, publishableKey: row.publishableKey }); const sess = await engineLogin({ url: ADMIN_URL, channelToken: token }, email, password);
      m[k] = { token, channelId: String(ch.id), channelCode: ch.code, storeId: row.storeId, account: row.account, ownerEmail: email, ownerPassword: password, x: httpExec({ url: ADMIN_URL, channelToken: token }, sess!.token) };
    }
    await raw().query(`create table if not exists oss_processed_event (account text not null, event_id text not null, seen_at timestamptz not null default now(), primary key (account, event_id)); create table if not exists oss_cell_state (key text primary key, value jsonb not null, updated_at timestamptz not null default now());`);
  }
  async function stop() { await env.server.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
  /** The platform operator (superadmin) on the default channel. */
  const operator = (query: string, variables?: any) => adminRaw(null, operatorToken, query, variables);
  return { ...env, g, raw, m, start, attach, stop, CONTROL, operatorBearer: () => operatorToken, shop, shopRaw, adminRaw, operator, A, BASE, SHOP_URL, ADMIN_URL, intents, defaultToken: testConfig.defaultChannelToken as string };
}
