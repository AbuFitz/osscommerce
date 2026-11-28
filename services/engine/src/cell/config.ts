import { ScopedIdentityPlugin } from '../identity/plugin.ts';
import { DefaultJobQueuePlugin, DefaultSearchPlugin, VendureConfig, LanguageCode } from '@vendure/core';
import { BullMQJobQueuePlugin } from '@vendure/job-queue-plugin/package/bullmq';
import { HardenPlugin } from '@vendure/harden-plugin';
import type { CellEnv } from './env.ts';
import { ThresholdStockDisplayStrategy } from './stock-display.ts';

/** Vendure configuration for ONE merchant cell. Built only from validated env; nothing here has an unsafe default.
 *  Tenancy: one cell = one database = one merchant (ADR 0001). Channels are not used as a tenant boundary. */
export function buildCellConfig(env: CellEnv): VendureConfig {
  const prod = env.APP_ENV === 'production';
  const redis = env.REDIS_URL ? new URL(env.REDIS_URL) : null;
  return {
    apiOptions: {
      port: 3000, adminApiPath: 'admin-api', shopApiPath: 'shop-api',
      adminApiPlayground: false, adminApiDebug: false, shopApiPlayground: false, shopApiDebug: false,
      cors: false,                                  // storefronts call the cell server-side; no browser CORS surface
    },
    authOptions: {
      tokenMethod: ['cookie', 'bearer'],
      requireVerification: true,
      superadminCredentials: { identifier: env.SUPERADMIN_USER, password: env.SUPERADMIN_PASSWORD },
      cookieOptions: { secret: env.COOKIE_SECRET, name: 'oss_session', httpOnly: true, secure: prod || env.APP_ENV === 'staging', sameSite: 'lax' },
    },
    dbConnectionOptions: { type: 'postgres', url: env.DATABASE_URL, synchronize: false, migrationsRun: false, logging: false, ssl: prod || env.APP_ENV === 'staging' ? { rejectUnauthorized: true } : false },
    catalogOptions: { stockDisplayStrategy: new ThresholdStockDisplayStrategy(env.LOW_STOCK_AT) },
    defaultLanguageCode: LanguageCode.en,
    defaultChannelToken: env.CHANNEL_TOKEN,
    paymentOptions: { paymentMethodHandlers: [] },   // Connect handler is registered by the cell bootstrap, never the default dummy handler
    plugins: [
      HardenPlugin.init({ maxQueryComplexity: 650, apiMode: prod ? 'prod' : 'dev', hideFieldSuggestions: prod, logComplexityScore: false }),
      redis
        ? BullMQJobQueuePlugin.init({ connection: { host: redis.hostname, port: Number(redis.port || 6379), password: redis.password || undefined, username: redis.username || undefined, tls: redis.protocol === 'rediss:' ? {} : undefined } })
        : DefaultJobQueuePlugin.init({
            // Jobs live in Postgres, so they survive restarts and are shared by every server and worker instance. Polling is slow on purpose:
            // nothing we queue is latency-critical, and a 2s poll costs far less database time than the 200ms default.
            useDatabaseForBuffer: true, pollInterval: 2000, concurrency: 2, gracefulShutdownTimeout: 20_000,
            setRetries: (_queue, job) => Math.max(job.retries ?? 0, 5),
            backoffStrategy: (_queue, attempts) => Math.min(60_000 * 2 ** (attempts - 1), 30 * 60_000),   // 1, 2, 4, 8, 16 minutes: bounded, then the job is marked failed and stays visible
          }),
      DefaultSearchPlugin.init({ bufferUpdates: true }),
      ...(env.IDENTITY_SCOPING === 'on' ? [ScopedIdentityPlugin] : []),
    ],
  };
}

/**
 * mergeConfig REPLACES arrays. A cell that merges its own plugins over this base and forgets to carry the base ones along silently loses query-complexity hardening, the durable job queue and search
 * (this happened: search errored in the running engine while every test, which builds its own config, passed). Boot refuses to continue if any of them is missing.
 */
export function assertCellPlugins(config: VendureConfig, opts: { identity?: boolean } = {}): void {
  const names = (config.plugins ?? []).map(p => ((p as { constructor?: { name?: string } }).constructor?.name !== 'Function' ? (p as { constructor?: { name?: string } }).constructor?.name : (p as { name?: string }).name) ?? '');
  const has = (re: RegExp) => names.some(n => re.test(n));
  const missing = [['HardenPlugin', /Harden/], ['a job queue plugin', /JobQueue/], ['DefaultSearchPlugin', /Search/], ...(opts.identity ? [['ScopedIdentityPlugin', /ScopedIdentity/]] : [])].filter(([, re]) => !has(re as RegExp)).map(([n]) => n);
  if (missing.length) throw new Error(`Cell configuration is missing ${missing.join(', ')}. Carry the base plugins over when merging (mergeConfig replaces arrays).`);
}
