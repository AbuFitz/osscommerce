import type { NextFunction, Request, Response } from 'express';

/**
 * Noisy-neighbour protection on a shared engine. Each merchant gets its own concurrency allowance and request-rate allowance, so one merchant's burst (a flash sale, a scraper, a runaway import) can fill
 * ITS allowance but never the cell's: every other merchant keeps being served. The numbers come from the measured capacity profile (shared cells will not start in staging or production without them); nothing here assumes any.
 * The same counters are the per-merchant usage the control plane reads to decide where merchants should live.
 */
export interface Limits { maxConcurrent: number; ratePerSecond: number }
export interface Usage { requests: number; busyMs: number; errors: number; throttled: number }
const empty = (): Usage => ({ requests: 0, busyMs: 0, errors: 0, throttled: 0 });

const REJECTED = JSON.stringify({ errors: [{ message: 'This store is receiving too many requests. Please try again in a moment.', extensions: { code: 'THROTTLED' } }] }); const REJECTED_LENGTH = String(Buffer.byteLength(REJECTED));
export class Bulkhead {
  private per = new Map<string, { inflight: number; tokens: number; last: number; usage: Usage }>(); private durations: number[] = []; private total = { requests: 0, errors: 0 }; private since: number;
  constructor(readonly limits: Limits, private now: () => number = Date.now) { if (!(limits.maxConcurrent >= 1) || !(limits.ratePerSecond > 0)) throw new Error('Bulkhead limits must be positive; take them from the capacity profile.'); this.since = now(); }
  private slot(key: string) { let s = this.per.get(key); if (!s) this.per.set(key, s = { inflight: 0, tokens: this.limits.ratePerSecond, last: this.now(), usage: empty() }); return s; }
  /** Returns a release function if the request may proceed, or the reason it may not. */
  admit(key: string): { ok: true; release: (status: number, ms: number) => void } | { ok: false; reason: 'rate' | 'concurrency' } {
    const s = this.slot(key); const t = this.now(); s.tokens = Math.min(this.limits.ratePerSecond, s.tokens + ((t - s.last) / 1000) * this.limits.ratePerSecond); s.last = t;
    if (s.inflight >= this.limits.maxConcurrent) { s.usage.throttled++; return { ok: false, reason: 'concurrency' }; } if (s.tokens < 1) { s.usage.throttled++; return { ok: false, reason: 'rate' }; }
    s.tokens -= 1; s.inflight++; s.usage.requests++;
    return { ok: true, release: (status, ms) => { s.inflight--; s.usage.busyMs += ms; if (status >= 500) { s.usage.errors++; this.total.errors++; } this.total.requests++; this.durations.push(ms); if (this.durations.length > 2000) this.durations.shift(); } };
  }
  /** Usage since the last call, per merchant key, then reset. Also the cell-wide latency and error rate for the same window. */
  drain(): { windowSeconds: number; merchants: Record<string, Usage>; p95Ms: number; errorRate: number } {
    const t = this.now(); const merchants: Record<string, Usage> = {}; for (const [k, s] of this.per) { if (s.usage.requests || s.usage.throttled) merchants[k] = s.usage; s.usage = empty(); }
    const d = [...this.durations].sort((a, b) => a - b); const p95 = d.length ? d[Math.min(d.length - 1, Math.floor(d.length * 0.95))] : 0; const errorRate = this.total.requests ? this.total.errors / this.total.requests : 0;
    const out = { windowSeconds: Math.max(1, Math.round((t - this.since) / 1000)), merchants, p95Ms: p95, errorRate }; this.since = t; this.durations = []; this.total = { requests: 0, errors: 0 }; return out;
  }
}

/** Express middleware for the shop and admin APIs. Requests are keyed by the channel token the caller sent; the platform's own default-channel token is exempt (operator traffic). */
export function bulkheadMiddleware(b: Bulkhead, o: { header?: string; exemptTokens?: string[] } = {}) {
  const header = (o.header ?? 'vendure-token').toLowerCase(); const exempt = new Set(o.exemptTokens ?? []);
  return (req: Request, res: Response, next: NextFunction) => {
    const key = String(req.headers[header] ?? ''); if (!key || exempt.has(key)) return next();
    const a = b.admit(key);
    // A rejection must cost as little as possible: it is the path a flood takes. Pre-serialised body, no framework helpers, connection closed.
    if (!a.ok) { res.writeHead(a.reason === 'rate' ? 429 : 503, { 'content-type': 'application/json', 'content-length': REJECTED_LENGTH, 'retry-after': '1', connection: 'close' }); res.end(REJECTED); return; }
    const started = Date.now(); let done = false; const finish = () => { if (done) return; done = true; a.release(res.statusCode, Date.now() - started); };
    res.on('finish', finish); res.on('close', finish); next();
  };
}
