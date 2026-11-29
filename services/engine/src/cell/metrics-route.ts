import express from 'express';
import { verify } from './outbox.ts';

export const METRICS_PATH = '/control/metrics';
export interface MetricsSnapshot { cell: string; at: string; process: { cpuSeconds: number; wallSeconds: number; memoryBytes: number; uptimeSeconds: number }; db: { connections: number; idle: number; waiting: number; sizeBytes: number | null }; queue: { pending: number; failed: number }; latencyP95Ms: number; errorRate: number; windowSeconds: number; merchants: { storeId: string; requests: number; busyMs: number; errors: number; throttled: number }[] }
/** Control plane -> cell: what this cell is carrying right now, and what each merchant on it is costing. Signed like every other control call. Reading it resets the per-merchant window. */
export function metricsMiddleware(o: { secret: string; snapshot: () => Promise<MetricsSnapshot> }) {
  const r = express.Router();
  r.post('/', express.raw({ type: '*/*', limit: '1kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!verify(o.secret, raw, String(req.headers['oss-signature'] ?? ''))) { res.status(401).json({ error: 'unauthorized' }); return; }
    try { res.status(200).json(await o.snapshot()); } catch { res.status(500).json({ error: 'unavailable' }); }
  });
  return r;
}
