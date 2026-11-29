import { Entity, PrimaryColumn, Column } from 'typeorm';
import type { ID, TransactionalConnection } from '@vendure/core';
import { PaymentError } from './connect-payments.ts';
import type { CheckoutGate, CheckoutGateSource } from './plugin.ts';

/**
 * Who a request, an event or a job is for. Everything merchant-specific about payments (connected account, publishable key, store id, checkout state) is looked up here
 * per call from a trusted key: the request's channel (resolved by Vendure from the channel token), or the connected account on a signed Stripe event. Nothing merchant-specific
 * lives in process-wide configuration, and nothing a shopper or browser sends can choose the merchant.
 */
export interface Merchant { storeId: string; channelId: string; account: string; publishableKey: string }
export class MerchantNotConfigured extends PaymentError { constructor() { super('Payments are not set up for this store.'); } }

export interface MerchantDirectory {
  /** The merchant of the channel this request is for. Throws MerchantNotConfigured (also for the platform's default channel). */
  forChannel(channelId: ID): Promise<Merchant>;
  forChannelOrNull(channelId: ID): Promise<Merchant | null>;
  /** The merchant that owns a connected Stripe account, or null. Used only with accounts taken from a signature-verified event. */
  forAccount(account: string): Promise<Merchant | null>;
  forStore(storeId: string): Promise<Merchant | null>;
  /** The store a channel belongs to, whether or not payments are set up for it yet. Used to apply store-level state (freeze, suspension) to merchants that are not yet taking payments. */
  storeIdForChannel(channelId: ID): Promise<string | null>;
  /** Is this store registered on this cell, whether or not payments are set up yet? A merchant that has not connected Stripe still has to be pausable, suspendable and movable. */
  storeExists(storeId: string): Promise<boolean>;
}

/** One merchant for every channel. Valid only for a dedicated cell (exactly one merchant by construction) and for tests. */
export function soleMerchant(m: Omit<Merchant, 'channelId'>): MerchantDirectory {
  const one = (channelId: ID): Merchant => ({ ...m, channelId: String(channelId) });
  return { async forChannel(id) { return one(id); }, async forChannelOrNull(id) { return one(id); }, async forAccount(a) { return a === m.account ? { ...m, channelId: '*' } : null; }, async forStore(s) { return s === m.storeId ? { ...m, channelId: '*' } : null; }, async storeIdForChannel() { return m.storeId; }, async storeExists(s) { return s === m.storeId; } };
}
/** An explicit table of merchants, for tests. */
export function fixedMerchants(list: Merchant[]): MerchantDirectory {
  const by = (f: (m: Merchant) => boolean) => list.find(f) ?? null;
  return { async forChannel(id) { const m = by(x => x.channelId === String(id)); if (!m) throw new MerchantNotConfigured(); return m; }, async forChannelOrNull(id) { return by(x => x.channelId === String(id)); }, async forAccount(a) { return by(x => x.account === a); }, async forStore(s) { return by(x => x.storeId === s); }, async storeIdForChannel(id) { return by(x => x.channelId === String(id))?.storeId ?? null; }, async storeExists(s) { return !!by(x => x.storeId === s); } };
}

/** The cell's own table of merchants. A connected account belongs to exactly one merchant and a channel to exactly one merchant: both are unique, so a misconfiguration cannot make two merchants share an account. */
@Entity('oss_merchant')
export class OssMerchant {
  @PrimaryColumn({ type: 'varchar', length: 100 }) storeId!: string;
  @Column({ type: 'varchar', length: 40, unique: true }) channelId!: string;
  @Column({ type: 'varchar', length: 60, nullable: true, unique: true }) account!: string | null;
  @Column({ type: 'varchar', length: 200, default: '' }) publishableKey!: string;
}

export class DbMerchants implements MerchantDirectory {
  private cache = new Map<string, { at: number; m: Merchant | null }>();
  constructor(private conn: () => TransactionalConnection, private ttlMs = 15_000) {}
  private repo() { return this.conn().rawConnection.getRepository(OssMerchant); }
  private to(r: OssMerchant | null): Merchant | null { return r && r.account ? { storeId: r.storeId, channelId: r.channelId, account: r.account, publishableKey: r.publishableKey } : null; }
  private async cached(key: string, load: () => Promise<Merchant | null>) { const hit = this.cache.get(key); if (hit && Date.now() - hit.at < this.ttlMs) return hit.m; const m = await load(); this.cache.set(key, { at: Date.now(), m }); return m; }
  invalidate() { this.cache.clear(); }
  async forChannelOrNull(id: ID) { return this.cached(`c:${id}`, async () => this.to(await this.repo().findOne({ where: { channelId: String(id) } }))); }
  async forChannel(id: ID) { const m = await this.forChannelOrNull(id); if (!m) throw new MerchantNotConfigured(); return m; }
  async forAccount(a: string) { return this.cached(`a:${a}`, async () => this.to(await this.repo().findOne({ where: { account: a } }))); }
  async forStore(s: string) { return this.cached(`s:${s}`, async () => this.to(await this.repo().findOne({ where: { storeId: s } }))); }
  async storeExists(storeId: string) { return !!(await this.repo().findOne({ where: { storeId } })); }
  async storeIdForChannel(id: ID) { return (await this.repo().findOne({ where: { channelId: String(id) } }))?.storeId ?? null; }
  /** Register or update a merchant. Refuses to move a connected account or a channel from one merchant to another. */
  async upsert(m: { storeId: string; channelId: string; account: string | null; publishableKey: string }) {
    const r = this.repo(); const mine = await r.findOne({ where: { storeId: m.storeId } });
    if (mine && mine.channelId !== m.channelId) throw new Error('A merchant cannot be moved to another channel.');
    if (m.account) { const other = await r.findOne({ where: { account: m.account } }); if (other && other.storeId !== m.storeId) throw new Error('That connected account already belongs to another merchant.'); }
    await r.save(r.create(m)); this.invalidate();
  }
}

/** Checkout availability per merchant. Independent reasons per merchant: one merchant's restriction never touches another's. */
export interface CheckoutGates { for(storeId: string): CheckoutGate }
export class MemGates implements CheckoutGates {
  private g = new Map<string, import('./plugin.ts').MemGate>(); constructor(private make: () => import('./plugin.ts').MemGate) {}
  for(storeId: string) { let x = this.g.get(storeId); if (!x) this.g.set(storeId, x = this.make()); return x; }
}
export class DbGates implements CheckoutGates {
  constructor(private sql: (q: string, p?: unknown[]) => Promise<any[]>) {}
  for(storeId: string): CheckoutGate {
    const sql = this.sql; const key = (s: CheckoutGateSource) => `checkout:${storeId}:${s}`;
    return {
      async get() { const rows = await sql(`select value from oss_cell_state where key like $1`, [`checkout:${storeId.replace(/[\\%_]/g, '\\$&')}:%`]); const blocked = rows.map(r => r.value as { allowed?: boolean; reason?: string }).find(v => v.allowed === false); return blocked ? { allowed: false, reason: blocked.reason } : { allowed: true }; },
      async isClosed(source) { const r = await sql(`select value from oss_cell_state where key = $1`, [key(source)]); return r[0]?.value?.allowed === false; },
      async set(allowed, reason, source = 'payments') { await sql(`insert into oss_cell_state (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()`, [key(source), JSON.stringify({ allowed, reason })]); },
    };
  }
}
