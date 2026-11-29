import { assessCell, limitOf, windowWorst } from './capacity.ts';
import { RESOURCES, type CapacityProfile, type Cell, type MerchantClass, type Resource, type Sample } from './types.ts';

export interface PlacementInput {
  cells: Cell[]; profiles: CapacityProfile[]; samples: Record<string, Sample[]>;
  merchantClass: MerchantClass; region?: string;
  /** An exceptional merchant that must not share. Always provisions a dedicated cell (and says why). */
  dedicatedReason?: string;
  /** Allow cells with no measured profile. For development and staging only; never production. */
  allowUnmeasured?: boolean;
}
export type Decision =
  | { action: 'place'; cellId: string; projectedHeadroom: number; binding?: Resource; considered: Rejected[] }
  | { action: 'provision_shared'; reason: string; considered: Rejected[] }
  | { action: 'provision_dedicated'; reason: string };
export interface Rejected { cellId: string; reason: string }

const profileFor = (c: Cell, profiles: CapacityProfile[]) => profiles.find(p => p.engineVersion === c.engineVersion && p.cellPlan === c.cellPlan) ?? null;

/**
 * Where a new merchant goes. A shared cell is a candidate only if it is active, healthy, open to new merchants, in the region, MEASURED, and still within its limits on every resource
 * after adding what one merchant of this class has been measured to cost. The cell with the most remaining headroom wins (merchants spread; ties break on cell id so the answer is repeatable).
 * No merchant count appears anywhere: capacity comes only from measurement. If nothing qualifies the answer is to provision a cell, not to squeeze one in.
 */
export function placeMerchant(i: PlacementInput): Decision {
  if (i.dedicatedReason) return { action: 'provision_dedicated', reason: i.dedicatedReason };
  const considered: Rejected[] = []; const ok: { cell: Cell; headroom: number; binding?: Resource }[] = [];
  for (const c of [...i.cells].sort((a, b) => a.cellId.localeCompare(b.cellId))) {
    const no = (reason: string) => void considered.push({ cellId: c.cellId, reason });
    if (c.kind !== 'shared') { no('dedicated'); continue; } if (c.state !== 'active') { no(`state is ${c.state}`); continue; } if (!c.healthy) { no('unhealthy'); continue; } if (!c.acceptsNewMerchants) { no('closed to new merchants'); continue; }
    if (i.region && c.region && c.region !== i.region) { no(`region ${c.region}`); continue; }
    const profile = profileFor(c, i.profiles); const samples = i.samples[c.cellId] ?? [];
    if (!profile) { if (!i.allowUnmeasured) { no('unmeasured: no capacity profile'); continue; } ok.push({ cell: c, headroom: 0 }); continue; }
    const a = assessCell(c, samples, profile); if (a.status === 'unmeasured') { if (!i.allowUnmeasured) { no(a.reasons[0]); continue; } }
    if (a.status === 'saturated' || a.status === 'warn') { no(`${a.status}: ${a.reasons[0]}`); continue; }
    const cost = profile.perMerchant[i.merchantClass]; const worst = windowWorst(samples); let min = Infinity; let binding: Resource | undefined; let over: string | null = null;
    for (const r of RESOURCES) { const add = (cost as Record<string, number | undefined>)[r]; const cur = worst[r]; if (add == null || cur == null) continue; const lim = limitOf(profile, r); const h = (lim - (cur + add)) / lim; if (h < 0) over = `${r} would reach ${cur + add} of ${lim}`; if (h < min) { min = h; binding = r; } }
    if (over) { no(`would exceed a limit: ${over}`); continue; }
    ok.push({ cell: c, headroom: min === Infinity ? 1 : min, binding });
  }
  if (!ok.length) return { action: 'provision_shared', reason: 'no open, measured shared cell has room for this merchant', considered };
  ok.sort((a, b) => b.headroom - a.headroom || a.cell.cellId.localeCompare(b.cell.cellId)); const best = ok[0];
  return { action: 'place', cellId: best.cell.cellId, projectedHeadroom: best.headroom, binding: best.binding, considered };
}
