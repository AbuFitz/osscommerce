import { createHmac } from 'node:crypto';
import type { Cell } from './types.ts';
import type { CellControl, CellMetricsReport, GateSource } from './ports.ts';

/** The same signature the cells verify (services/engine/src/cell/outbox.ts): `t=<unix seconds>,v1=<hmac-sha256 of "<t>.<body>">`. */
export const signBody = (secret: string, body: string, now = Math.floor(Date.now() / 1000)) => `t=${now},v1=${createHmac('sha256', secret).update(`${now}.${body}`).digest('hex')}`;

/** Talks to a running cell over its signed control surface. Secrets are looked up per cell from the platform's vault at call time, never stored in the database. */
export class HttpCellControl implements CellControl {
  constructor(private o: { secretFor: (c: Cell) => string; fetch?: typeof fetch; timeoutMs?: number }) {}
  private f = (u: string, i: RequestInit) => (this.o.fetch ?? fetch)(u, { ...i, signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000) });
  private async post(c: Cell, path: string, body: object) { const raw = JSON.stringify(body); const r = await this.f(new URL(path, c.url).toString(), { method: 'POST', headers: { 'content-type': 'application/json', 'oss-signature': signBody(this.o.secretFor(c), raw) }, body: raw }); return r; }
  async probe(c: Cell) {
    try { const h = await this.f(new URL('/health', c.url).toString(), { method: 'GET' }); const r = await this.f(new URL('/ready', c.url).toString(), { method: 'GET' }); const j = await h.json().catch(() => ({})) as { version?: string };
      return { ready: h.ok && r.ok, detail: h.ok && r.ok ? undefined : `health ${h.status}, ready ${r.status}`, version: j.version }; }
    catch (e) { return { ready: false, detail: e instanceof Error ? e.message : String(e) }; }
  }
  async registerMerchant(c: Cell, m: { storeId: string; channelCode: string; account: string | null; publishableKey: string }) { const r = await this.post(c, '/control/merchant', m); if (!r.ok) throw new Error(`cell refused the merchant (${r.status}): ${(await r.text().catch(() => '')).slice(0, 200)}`); }
  async setGate(c: Cell, storeId: string, allowed: boolean, reason: string | undefined, source: GateSource, sequence: number) { const r = await this.post(c, '/control/checkout', { storeId, allowed, reason, sequence, source }); if (!r.ok) throw new Error(`cell refused the gate change (${r.status}): ${(await r.text().catch(() => '')).slice(0, 200)}`); }
  async reindex(c: Cell, storeId: string) { const r = await this.post(c, '/control/reindex', { storeId }); if (r.status !== 202) throw new Error(`cell could not reindex (${r.status})`); }
  async metrics(c: Cell): Promise<CellMetricsReport> { const r = await this.post(c, '/control/metrics', {}); if (!r.ok) throw new Error(`cell metrics unavailable (${r.status})`); return await r.json() as CellMetricsReport; }
}
