import { assessCell } from './capacity.ts';
import type { CapacityProfile, Cell, Sample, UsageRow } from './types.ts';

export type Action = { storeId: string; action: 'throttle' | 'move' | 'dedicated_candidate'; reason: string };
/**
 * Noisy-neighbour detection from MEASUREMENT: a merchant is exceptional only when its load in the window exceeds what the load test measured for a merchant at peak. It is throttled while the cell is healthy,
 * moved when the cell has no headroom left, and proposed for a dedicated cell when it has been exceptional for `sustained` consecutive windows. Throttling and moving are safe to automate; a dedicated cell is a commercial decision and is only proposed.
 * `windows` are consecutive usage windows, oldest first, each of `windowSeconds`.
 */
export function noisyNeighbours(cell: Cell, profile: CapacityProfile | null, samples: Sample[], windows: UsageRow[][], windowSeconds: number, sustained: number): Action[] {
  if (!profile) return []; const peak = profile.perMerchant.peak; if (peak.requests == null && peak.db_ms == null) return [];
  const status = assessCell(cell, samples, profile).status; const last = windows.at(-1) ?? []; const out: Action[] = [];
  const over = (u: UsageRow) => (peak.requests != null && u.requests / windowSeconds > peak.requests) || (peak.db_ms != null && u.dbMs / windowSeconds > peak.db_ms);
  for (const u of last.filter(over)) {
    const run = windows.slice(-sustained).filter(w => w.some(x => x.storeId === u.storeId && over(x))).length;
    if (sustained > 0 && windows.length >= sustained && run >= sustained) out.push({ storeId: u.storeId, action: 'dedicated_candidate', reason: `above the measured peak for ${sustained} consecutive windows` });
    else if (status === 'warn' || status === 'saturated') out.push({ storeId: u.storeId, action: 'move', reason: `above the measured peak while the cell is ${status}` });
    else out.push({ storeId: u.storeId, action: 'throttle', reason: 'above the measured peak' });
  }
  return out;
}
