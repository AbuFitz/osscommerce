import { z } from 'zod';

/** Cell configuration. One engine process serves exactly one merchant: store, channel, database and Stripe account are fixed at boot.
 *  Fails closed: missing or unsafe settings stop the process rather than falling back to defaults. */
const Base = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']),
  /** The merchant portal's public address. Staff invitation and password-reset emails link here. */
  PORTAL_URL: z.string().url().optional(),
  STORE_ID: z.string().min(3), CELL_ID: z.string().min(3), CHANNEL_TOKEN: z.string().min(16),
  DATABASE_URL: z.string().url(),
  /** Direct (non-pooled) connection for migrations. Falls back to DATABASE_URL. */
  DATABASE_URL_DIRECT: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  SUPERADMIN_USER: z.string().min(1), SUPERADMIN_PASSWORD: z.string().min(1),
  COOKIE_SECRET: z.string().min(32),
  /** Merchant-scoped shopper identity (src/identity). 'on' for every shared cell. A cell that already holds shopper accounts must run `identity:rescope --apply` BEFORE this is switched on, or those shoppers cannot sign in. */
  /** 'shared': many merchants on this engine (each its own channel). 'dedicated': exactly one merchant, on the default channel. Shared cells require IDENTITY_SCOPING=on. */
  CELL_KIND: z.enum(['dedicated', 'shared']).default('dedicated'),
  IDENTITY_SCOPING: z.enum(['on', 'off']).default('on'),
  STRIPE_SECRET_KEY: z.string().startsWith('sk_'), STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_'),
  /** Legacy single-merchant setting: a dedicated cell registers this merchant at boot. Shared cells leave it unset and register merchants through the signed control route. */
  STRIPE_CONNECTED_ACCOUNT_ID: z.string().startsWith('acct_').optional(),
  /** Shoppers see "low stock" at or below this many saleable units. */
  LOW_STOCK_AT: z.coerce.number().int().min(0).max(1000).default(5),
  NEXT_PUBLIC_OSS_DEMO: z.string().optional(),
});
export type CellEnv = z.infer<typeof Base>;

export function parseEnv(raw: Record<string, string | undefined>): CellEnv {
  const e = Base.parse(raw);
  const prodLike = e.APP_ENV === 'production' || e.APP_ENV === 'staging';
  if (e.APP_ENV === 'production' && !e.STRIPE_SECRET_KEY.startsWith('sk_live_') && !e.STRIPE_SECRET_KEY.startsWith('rk_live_')) throw new Error('Production requires a live Stripe key.');
  if (e.APP_ENV !== 'production' && /^(sk|rk)_live_/.test(e.STRIPE_SECRET_KEY)) throw new Error('A live Stripe key must never run outside production.');
  if (prodLike && (e.SUPERADMIN_USER === 'superadmin' || e.SUPERADMIN_PASSWORD === 'superadmin')) throw new Error('Default superadmin credentials are not allowed.');
  if (e.APP_ENV === 'production' && e.NEXT_PUBLIC_OSS_DEMO) throw new Error('Demo mode must not be set in production.');
  if (e.CELL_KIND === 'shared' && e.IDENTITY_SCOPING !== 'on') throw new Error('A shared cell requires IDENTITY_SCOPING=on: without it, one shopper account would be shared by every merchant.');
  return e;
}
