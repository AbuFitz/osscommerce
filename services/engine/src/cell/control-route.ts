import express from 'express';
import { z } from 'zod';
import { verify } from './outbox.ts';
import type { CheckoutGateSource } from './plugin.ts';
import { clearFreezeCache } from './freeze-guard.ts';
import type { CheckoutGates, MerchantDirectory } from './merchants.ts';

export const CONTROL_PATH = '/control/checkout';
export const MERCHANT_PATH = '/control/merchant';
const Body = z.object({ storeId: z.string().min(3).max(100), allowed: z.boolean(), reason: z.string().max(200).optional(), sequence: z.number().int().nonnegative(), source: z.enum(['payments', 'merchant', 'platform', 'migration']).default('payments') });
const MerchantBody = z.object({ storeId: z.string().min(3).max(100), channelCode: z.string().min(1).max(100), account: z.string().startsWith('acct_').max(60).nullable(), publishableKey: z.string().max(200).default('') });

/** Control plane -> cell: switch one checkout restriction source on or off FOR ONE MERCHANT. Signed, replay-limited, and ordered per (merchant, source) so a late
 *  "allowed" cannot undo a newer "blocked", while merchant and payment restrictions, and different merchants, remain independent. The merchant must already be registered on this cell. */
export function controlMiddleware(o: { secret: string; gates: CheckoutGates; merchants: MerchantDirectory }) {
  const last = new Map<string, number>(); const r = express.Router();
  r.post('/', express.raw({ type: 'application/json', limit: '8kb' }), async (req, res) => {
    const raw = req.body.toString('utf8');
    if (!verify(o.secret, raw, String(req.headers['oss-signature'] ?? ''))) { res.status(401).json({ error: 'unauthorized' }); return; }
    let json: unknown; try { json = JSON.parse(raw || '{}'); } catch { res.status(400).json({ error: 'invalid' }); return; }
    const b = Body.safeParse(json); if (!b.success) { res.status(400).json({ error: 'invalid' }); return; }
    if (!(await o.merchants.storeExists(b.data.storeId))) { res.status(404).json({ error: 'unknown store' }); return; }
    const key = `${b.data.storeId}:${b.data.source as CheckoutGateSource}`; if (b.data.sequence < (last.get(key) ?? -1)) { res.status(200).json({ stale: true }); return; }
    last.set(key, b.data.sequence); await o.gates.for(b.data.storeId).set(b.data.allowed, b.data.reason, b.data.source); clearFreezeCache(); res.status(200).json({ ok: true });
  });
  return r;
}

/** Control plane -> cell: register or update a merchant's payment settings (connected account, publishable key). Signed. A connected account can belong to one merchant only; a merchant cannot change channel. */
export function merchantAdminMiddleware(o: { secret: string; upsert(b: z.infer<typeof MerchantBody>): Promise<void> }) {
  const r = express.Router();
  r.post('/', express.raw({ type: 'application/json', limit: '8kb' }), async (req, res) => {
    const raw = req.body.toString('utf8');
    if (!verify(o.secret, raw, String(req.headers['oss-signature'] ?? ''))) { res.status(401).json({ error: 'unauthorized' }); return; }
    let json: unknown; try { json = JSON.parse(raw || '{}'); } catch { res.status(400).json({ error: 'invalid' }); return; }
    const b = MerchantBody.safeParse(json); if (!b.success) { res.status(400).json({ error: 'invalid' }); return; }
    try { await o.upsert(b.data); res.status(200).json({ ok: true }); } catch (e) { res.status(409).json({ error: e instanceof Error ? e.message : 'refused' }); }
  });
  return r;
}
