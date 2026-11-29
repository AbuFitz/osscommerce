/**
 * The cell's process entry point. One cell serves one merchant: its database, channel token and Stripe account are fixed by environment at boot.
 *
 *   tsx src/main.ts                    run the API server (MODE=server), the job worker (MODE=worker) or both in one process (MODE=both, the default for a small cell)
 *   tsx src/main.ts migrate:generate N create a migration from the difference between the code and the database
 *   tsx src/main.ts migrate:run        apply pending migrations and exit
 *   tsx src/main.ts setup              first-time data: UK zone and VAT, delivery method, the Connect payment method, tax classes and the merchant's own administrator
 */
import path from 'node:path';
import Stripe from 'stripe';
import { bootstrap, bootstrapWorker, generateMigration, runMigrations, mergeConfig, JobQueueService, TransactionalConnection, PasswordCipher, RequestContextService, RequestContext, ChannelService, RoleService, AdministratorService, PaymentMethodService, Permission, LanguageCode, isGraphQlErrorResult, User, DefaultSchedulerPlugin, TaxCategoryService, type VendureConfig } from '@vendure/core';
import { TAX_CATEGORY_NAME } from '@oss-commerce/contracts';
import { populate } from '@vendure/core/cli';
import { parseEnv } from './cell/env.ts';
import { assertCellPlugins, buildCellConfig } from './cell/config.ts';
import { CellPlugin, vendureWebhookPlatform } from './cell/plugin.ts';
import { DbGates, DbMerchants, OssMerchant } from './cell/merchants.ts';
import { applyIdRange, checkIdRange } from './isolation/id-range.ts';
import { liveStripe } from './cell/stripe-live.ts';
import { MERCHANT_PERMISSIONS } from './cell/merchant-role.ts';
import { syncMerchantRoles } from './cell/role-sync.ts';
import { syncSuperadmin } from './cell/superadmin-sync.ts';
import { PackRefillPlugin } from './cell/pack-refill.ts';
import { CatalogueFieldsPlugin } from './cell/catalogue-fields.ts';
import { assetPlugin, readAssetEnv, checkAssetStorage, ASSET_LIMITS } from './cell/assets.ts';
import { allLaunchChecksPass, launchChecks } from './cell/launch-readiness.ts';

const env = parseEnv(process.env);
const assets = readAssetEnv(process.env);
if (!assets && env.APP_ENV === 'production') throw new Error('Production needs object storage for media: set the ASSET_S3_* variables.');
const extra = { PUBLISHABLE_KEY: process.env.STRIPE_PUBLISHABLE_KEY ?? '', CONTROL_SECRET: process.env.CONTROL_SECRET, PORT: Number(process.env.PORT ?? 3000), MODE: (process.env.MODE ?? 'both') as 'server' | 'worker' | 'both' };
const providerChecks = launchChecks({ assets, stripeSecretKey: env.STRIPE_SECRET_KEY, stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET, stripeConnectedAccountId: env.STRIPE_CONNECTED_ACCOUNT_ID, stripePublishableKey: extra.PUBLISHABLE_KEY });

// Filled in once the application is up; the webhook adapter and the checkout gate need the live database connection.
let conn!: TransactionalConnection; let ctx!: RequestContext;
const sql = (q: string, p: unknown[] = []) => conn.rawConnection.query(q, p);
/** Small durable state the cell owns outside Vendure's schema: processed webhook events (so a replay is ignored) and the checkout gate. */
const STATE_DDL = `create table if not exists oss_processed_event (account text not null, event_id text not null, seen_at timestamptz not null default now(), primary key (account, event_id));
create table if not exists oss_cell_state (key text primary key, value jsonb not null, updated_at timestamptz not null default now());`;
const merchants = new DbMerchants(() => conn); const gates = new DbGates(sql);
const storeByToken = new Map<string, string | null>();
let lastCpu = process.cpuUsage(); let lastWall = Date.now();
/** What this cell carries and what each merchant on it costs: read by the control plane's collector through the signed /control/metrics route (which resets the per-merchant window). */
async function metricsSnapshot(drain: { windowSeconds: number; merchants: Record<string, { requests: number; busyMs: number; errors: number; throttled: number }>; p95Ms: number; errorRate: number }) {
  const cpu = process.cpuUsage(lastCpu); const wall = Date.now() - lastWall; lastCpu = process.cpuUsage(); lastWall = Date.now();
  const pool = (conn.rawConnection.driver as unknown as { master?: { totalCount: number; idleCount: number; waitingCount: number } }).master;
  const [size] = await sql('select pg_database_size(current_database())::bigint as b').catch(() => [{ b: null }]); const [q] = await sql(`select count(*) filter (where state in ('PENDING','RETRYING','RUNNING'))::int as pending, count(*) filter (where state = 'FAILED')::int as failed from job_record`).catch(() => [{ pending: 0, failed: 0 }]);
  const merchantsOut: { storeId: string; requests: number; busyMs: number; errors: number; throttled: number }[] = [];
  for (const [token, u] of Object.entries(drain.merchants)) { if (!storeByToken.has(token)) storeByToken.set(token, (await sql(`select m."storeId" s from oss_merchant m join channel c on c.id::text = m."channelId" where c.token = $1`, [token]))[0]?.s ?? null); const storeId = storeByToken.get(token); if (storeId) merchantsOut.push({ storeId, ...u }); }
  return { cell: env.CELL_ID, at: new Date().toISOString(), process: { cpuSeconds: (cpu.user + cpu.system) / 1e6, wallSeconds: wall / 1000, memoryBytes: process.memoryUsage().rss, uptimeSeconds: process.uptime() }, db: { connections: pool?.totalCount ?? 0, idle: pool?.idleCount ?? 0, waiting: pool?.waitingCount ?? 0, sizeBytes: size?.b == null ? null : Number(size.b) }, queue: { pending: q?.pending ?? 0, failed: q?.failed ?? 0 }, latencyP95Ms: drain.p95Ms, errorRate: drain.errorRate, windowSeconds: drain.windowSeconds, merchants: merchantsOut };
}
/** A cell created before merchants were per request holds one merchant's settings in its environment and keys its checkout state without a store. On boot those are registered as the cell's merchant
 *  (a dedicated cell stays exactly as it was) and the old checkout keys are re-keyed to that store. Idempotent. Shared cells register merchants through the signed control route instead. */
async function seedLegacyMerchant() {
  if (!env.STRIPE_CONNECTED_ACCOUNT_ID) return;
  const channel = (await sql('select id from channel where token = $1', [env.CHANNEL_TOKEN]))[0]; if (!channel) return;
  await merchants.upsert({ storeId: env.STORE_ID, channelId: String(channel.id), account: env.STRIPE_CONNECTED_ACCOUNT_ID, publishableKey: extra.PUBLISHABLE_KEY });
  await sql(`update oss_cell_state set key = 'checkout:' || $1 || ':' || substr(key, 10) where key in ('checkout:payments', 'checkout:merchant')`, [env.STORE_ID]);
  await sql(`delete from oss_cell_state where key = 'checkout'`);
}
async function upsertMerchant(b: { storeId: string; channelCode: string; account: string | null; publishableKey: string }) {
  const ch = (await sql('select id from channel where code = $1', [b.channelCode]))[0]; if (!ch) throw new Error('No channel has that code on this cell.');
  await merchants.upsert({ storeId: b.storeId, channelId: String(ch.id), account: b.account, publishableKey: b.publishableKey });
}
const markIfNew = async (account: string, id: string) => (await sql(`insert into oss_processed_event (account, event_id) values ($1, $2) on conflict do nothing returning event_id`, [account, id])).length > 0;

function config(): VendureConfig {
  const sdk = new Stripe(env.STRIPE_SECRET_KEY);
  const platform = vendureWebhookPlatform({ merchants, conn: () => conn, markIfNew, gates, ctx: () => ctx });
  const base = buildCellConfig(env);
  // mergeConfig REPLACES arrays, so the cell's own plugins (query-complexity hardening, the durable job queue, search) must be carried over explicitly or they silently vanish.
  const merged = mergeConfig(base, {
    dbConnectionOptions: { migrations: [path.join(__dirname, 'migrations/*.+(js|ts)')] },
    assetOptions: ASSET_LIMITS,
    // /health: the process is up (used by the host's restart check, deliberately independent of the database so a database blip does not restart the engine).
    // /ready: the process can reach its database (used by humans and monitors).
    apiOptions: { port: extra.PORT, hostname: '0.0.0.0', trustProxy: 1, csrfPrevention: true,
      middleware: [{ route: '/health', beforeListen: true, handler: (_q: unknown, r: { json: (b: unknown) => void }) => r.json({ ok: true, cell: env.CELL_ID, version: process.env.ENGINE_VERSION }) },
        { route: '/ready', beforeListen: true, handler: async (_q: unknown, r: { status: (n: number) => { json: (b: unknown) => void } }) => { try { await sql('select 1'); r.status(200).json({ ready: true }); } catch { r.status(503).json({ ready: false }); } } },
        { route: '/launch-ready', beforeListen: true, handler: async (_q: unknown, r: { status: (n: number) => { json: (b: unknown) => void } }) => {
          let database = false; let checkout = false;
          try { await sql('select 1'); database = true; const ms = await sql('select "storeId" from oss_merchant where account is not null'); checkout = ms.length > 0 && (await Promise.all(ms.map((m: { storeId: string }) => gates.for(m.storeId).get()))).some(g => g.allowed); } catch { /* failed checks remain false */ }
          const checks = { database, checkout, ...providerChecks }; const ready = Object.values(checks).every(Boolean) && allLaunchChecksPass(providerChecks);
          r.status(ready ? 200 : 503).json({ ready, checks });
        } }] } as VendureConfig['apiOptions'],
    plugins: [...(base.plugins ?? []), ...(assets ? [assetPlugin(assets)] : []), DefaultSchedulerPlugin.init(), PackRefillPlugin, CatalogueFieldsPlugin, CellPlugin.init({ stripe: liveStripe(env.STRIPE_SECRET_KEY, sdk), sdk, webhookSecrets: [env.STRIPE_WEBHOOK_SECRET, ...(process.env.STRIPE_WEBHOOK_SECRET_PREVIOUS ? [process.env.STRIPE_WEBHOOK_SECRET_PREVIOUS] : [])], merchants, gates, upsertMerchant, metricsSnapshot, sharedCell: env.CELL_KIND === 'shared', ...(env.MERCHANT_MAX_CONCURRENT && env.MERCHANT_RATE_PER_SECOND ? { limits: { maxConcurrent: env.MERCHANT_MAX_CONCURRENT, ratePerSecond: env.MERCHANT_RATE_PER_SECOND, exemptTokens: [env.CHANNEL_TOKEN] } } : {}), controlSecret: extra.CONTROL_SECRET, portalUrl: env.PORTAL_URL }, platform)],
  });
  assertCellPlugins(merged, { identity: env.IDENTITY_SCOPING === 'on' }); return merged;
}
/** Internal work (webhooks, first-time setup) runs as the platform's superadmin. Merchants never get this identity. */
async function wire(app: { get: <T>(t: any) => T }) {
  conn = app.get(TransactionalConnection); const rcs = app.get<RequestContextService>(RequestContextService);
  const user = await conn.rawConnection.getRepository(User).findOne({ where: { identifier: env.SUPERADMIN_USER }, relations: ['roles', 'roles.channels'] });
  ctx = await rcs.create({ apiType: 'admin', ...(user ? { user } : {}) }); await sql(STATE_DDL); await seedLegacyMerchant();
  if (env.CELL_ID_RANGE_INDEX != null && env.CELL_ID_RANGE_SIZE != null) { const bad = await checkIdRange({ query: async (q, p) => ({ rows: await sql(q, p ?? []) }) }, { index: env.CELL_ID_RANGE_INDEX, size: env.CELL_ID_RANGE_SIZE }); if (bad.length) throw new Error(`This cell is configured for id range ${env.CELL_ID_RANGE_INDEX} but its database is not inside it: ${bad.slice(0, 3).join('; ')}. Run ids:range first.`); }
}

async function setup() {
  const email = process.env.MERCHANT_EMAIL, password = process.env.MERCHANT_PASSWORD, first = process.env.MERCHANT_FIRST_NAME ?? 'Store', last = process.env.MERCHANT_LAST_NAME ?? 'Owner';
  const shared = env.CELL_KIND === 'shared';                      // a shared cell's default channel is the platform's: no merchant owner is made on it, merchants are provisioned per channel
  if (!shared && (!email || !password || password.length < 12)) throw new Error('setup needs MERCHANT_EMAIL and MERCHANT_PASSWORD (12 characters or more).');
  const probe = await bootstrap(config()); const fresh = (await probe.get(TransactionalConnection).rawConnection.query(`select count(*)::int n from zone`))[0].n === 0; await probe.close();
  const app = !fresh ? await bootstrap(config()) : await populate(() => bootstrap(config()), { defaultLanguage: LanguageCode.en, defaultZone: 'UK', countries: [{ name: 'United Kingdom', code: 'GB', zone: 'UK' }], taxRates: [{ name: 'Standard', percentage: 20 }, { name: 'Reduced', percentage: 5 }, { name: 'Zero', percentage: 0 }], shippingMethods: [{ name: 'Standard delivery', price: 495 }], paymentMethods: [], collections: [] } as any);
  await wire(app); const channel = await app.get(ChannelService).getDefaultChannel(ctx);
  if (!channel.pricesIncludeTax) await app.get(ChannelService).update(ctx, { id: channel.id, pricesIncludeTax: true });      // prices are entered and shown as the customer pays them
  // Tax categories are global to the engine: the platform creates them once here; merchants can only read them.
  const tc = app.get(TaxCategoryService); const cats = await tc.findAll(ctx); for (const name of Object.values(TAX_CATEGORY_NAME)) if (!cats.items.some(t => t.name === name)) await tc.create(ctx, { name });
  const pm = app.get(PaymentMethodService); if (!(await pm.findAll(ctx)).items.some(m => m.code === 'stripe-connect')) await pm.create(ctx, { code: 'stripe-connect', enabled: true, handler: { code: 'stripe-connect', arguments: [] }, translations: [{ languageCode: LanguageCode.en, name: 'Card' }] });
  if (shared) { console.log(`setup complete (shared cell): platform data only, no merchant on channel ${channel.code}`); await app.close(); return; }
  const roles = app.get(RoleService); let role = (await roles.findAll(ctx)).items.find(r => r.code === 'merchant-owner');
  if (!role) role = await roles.create(ctx, { code: 'merchant-owner', description: 'Store owner', permissions: MERCHANT_PERMISSIONS, channelIds: [channel.id] });
  const admins = app.get(AdministratorService); const have = (await admins.findAll(ctx, { filter: { emailAddress: { eq: email } } })).items[0];
  if (!have) { const a = await admins.create(ctx, { emailAddress: email!, firstName: first, lastName: last, password: password!, roleIds: [role.id] }); if (isGraphQlErrorResult(a)) throw new Error('Could not create the merchant administrator.'); }
  console.log(`setup complete: channel ${channel.code}, merchant ${email}${have ? ' (already existed)' : ''}`); await app.close();
}

(async () => {
  const cmd = process.argv[2];
  if (cmd === 'migrate:generate') { await generateMigration(config(), { name: process.argv[3] ?? 'change', outputDir: path.join(__dirname, 'migrations') }); process.exit(0); }
  if (cmd === 'migrate:run') { const c = config(); if (env.DATABASE_URL_DIRECT) (c.dbConnectionOptions as { url?: string }).url = env.DATABASE_URL_DIRECT; const ran = await runMigrations(c); console.log(`migrations applied: ${ran.length ? ran.join(', ') : 'none pending'}`); process.exit(0); }
  if (cmd === 'setup') { await setup(); process.exit(0); }
  if (cmd === 'ids:range') {   // ids:range <index> <size> [--apply]: put this database's id sequences into the cell's range (dry run unless --apply)
    const { Client } = await import('pg'); const c = new Client({ connectionString: env.DATABASE_URL_DIRECT ?? env.DATABASE_URL }); await c.connect(); const r = await applyIdRange(c, { index: Number(process.argv[3]), size: Number(process.argv[4]) }, process.argv.includes('--apply')); console.log(JSON.stringify(r)); await c.end(); process.exit(r.conflicts.length ? 1 : 0);
  }
  if (cmd === 'identity:rescope') {   // dry run unless --apply; see src/identity/rescope.ts
    const { DataSource } = await import('typeorm'); const c = config(); const o = c.dbConnectionOptions as any; if (env.DATABASE_URL_DIRECT) o.url = env.DATABASE_URL_DIRECT;
    const ds = await new DataSource({ ...o, entities: [], migrations: [], synchronize: false }).initialize(); const code = (await ds.query('SELECT code FROM channel WHERE token = $1', [env.CHANNEL_TOKEN]))[0]?.code; if (!code) throw new Error('No channel has this cell\'s CHANNEL_TOKEN.');
    const { rescope } = await import('./identity/rescope.ts'); const r = await rescope(ds, code, process.argv.includes('--apply')); console.log(JSON.stringify({ channel: code, ...r })); await ds.destroy(); process.exit(r.conflicts.length ? 1 : 0);
  }
  if (extra.MODE === 'worker') { const w = await bootstrapWorker(config()); await wire(w.app); await w.startJobQueue(); console.log('cell worker running'); return; }
  const app = await bootstrap(config());
  try { const c = await syncSuperadmin(app.get(TransactionalConnection), app.get(PasswordCipher), env.SUPERADMIN_USER, env.SUPERADMIN_PASSWORD); const did = [c.identifier && 'username updated', c.password && 'password updated', c.retired.length && `retired ${c.retired.length} old operator account${c.retired.length > 1 ? 's' : ''} (${c.retired.join(', ')})`].filter(Boolean); if (did.length) console.log(`platform operator sign-in synced from the environment: ${did.join('; ')}`); }
  catch (e) { console.error(`PLATFORM OPERATOR SYNC FAILED, sign-in unchanged: ${e instanceof Error ? e.message : e}`); }  // loud, but never takes the shop down
  try { const ch = await syncMerchantRoles(app.get(TransactionalConnection)); if (ch.length) console.log(`merchant permissions brought up to date for: ${ch.join(', ')}`); } catch (e) { console.error(`MERCHANT ROLE SYNC FAILED: ${e instanceof Error ? e.message : e}`); }
  await wire(app);
  if (assets) void checkAssetStorage(assets).then(r => console.log(`asset storage check: ${r.ok ? 'OK' : 'FAILED'}, ${r.detail}`));
  if (extra.MODE === 'both') await app.get(JobQueueService).start();
  console.log(`cell ${env.CELL_ID} for store ${env.STORE_ID} listening on ${extra.PORT} (${extra.MODE}, ${env.APP_ENV})`);
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, async () => { await app.close(); process.exit(0); });
})().catch(e => { console.error('cell failed to start:', e instanceof Error ? e.message : e); process.exit(1); });
