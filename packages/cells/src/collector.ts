import type { CellControl, Registry } from './ports.ts';
import type { Cell } from './types.ts';

/**
 * Reads each cell's load and per-merchant usage into the control plane, and tracks health. This is the measurement everything else stands on: placement and noisy-neighbour decisions are made from these rows,
 * and the capacity profiles themselves are produced from them under load test. Units: `cpu` is CPU-seconds per wall-second (fractions of one core); `memory` is resident bytes; `queue_depth` is pending jobs.
 */
export async function collectCell(d: { reg: Registry; control: CellControl; now?: () => Date }, c: Cell): Promise<{ ok: boolean; detail?: string }> {
  const at = (d.now ?? (() => new Date()))();
  try {
    const m = await d.control.metrics(c);
    await d.reg.addSample(c.cellId, { at, cpu: m.process.wallSeconds > 0 ? m.process.cpuSeconds / m.process.wallSeconds : undefined, memory: m.process.memoryBytes, db_connections: m.db.connections, db_size_bytes: m.db.sizeBytes ?? undefined, queue_depth: m.queue.pending, p95_latency_ms: m.latencyP95Ms, error_rate: m.errorRate, activeMerchants: (await d.reg.storesOn(c.cellId)).length });
    // a store id the cell reports that this cell is not supposed to hold is dropped, not recorded against anyone
    const mine = new Set((await d.reg.storesOn(c.cellId)).map(s => s.storeId)); await d.reg.addUsage(c.cellId, at, m.merchants.filter(x => mine.has(x.storeId)).map(x => ({ storeId: x.storeId, requests: x.requests, dbMs: x.busyMs, errors: x.errors, throttled: x.throttled })));
    await d.reg.recordHealth(c.cellId, 'metrics', true); return { ok: true };
  } catch (e) { const detail = e instanceof Error ? e.message : String(e); await d.reg.recordHealth(c.cellId, 'metrics', false, detail); return { ok: false, detail }; }
}

/**
 * Health with hysteresis: a cell is marked unhealthy only after `failuresToDown` consecutive failed probes and healthy again only after `successesToUp` consecutive good ones, so one dropped request neither takes a
 * cell's merchants offline nor flaps them. Only that cell is affected: every other cell keeps serving. Both thresholds are required arguments (they are operational policy, not defaults).
 */
export async function checkHealth(d: { reg: Registry; control: CellControl }, c: Cell, p: { failuresToDown: number; successesToUp: number }): Promise<{ healthy: boolean; changed: boolean }> {
  const probe = await d.control.probe(c); await d.reg.recordHealth(c.cellId, 'ready', probe.ready, probe.detail);
  const recent = await d.reg.recentHealth(c.cellId, 'ready', Math.max(p.failuresToDown, p.successesToUp));
  let healthy = c.healthy;
  if (c.healthy && recent.length >= p.failuresToDown && recent.slice(0, p.failuresToDown).every(ok => !ok)) healthy = false;
  if (!c.healthy && recent.length >= p.successesToUp && recent.slice(0, p.successesToUp).every(ok => ok)) healthy = true;
  if (healthy !== c.healthy) await d.reg.patchCell(c.cellId, { healthy });
  return { healthy, changed: healthy !== c.healthy };
}
