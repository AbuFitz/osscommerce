import { RESOURCES, type CapacityProfile, type Cell, type Resource, type Sample } from './types.ts';

/** The most a cell may carry on a resource: the measured saturation point less the safety margin. */
export const limitOf = (p: CapacityProfile, r: Resource) => p.thresholds[r] * (1 - p.safetyMargin);
/** Where attention starts: one more safety margin below the limit. Derived from the same measured profile; no separate constant. */
export const warnAt = (p: CapacityProfile, r: Resource) => p.thresholds[r] * (1 - 2 * p.safetyMargin);

export type Status = 'unmeasured' | 'ok' | 'warn' | 'saturated';
export interface Assessment { status: Status; headroom: Partial<Record<Resource, number>>; binding?: Resource; reasons: string[] }

/** Conservative view of a recent window: the worst value of each resource, so a brief quiet moment cannot hide saturation. */
export function windowWorst(samples: Sample[]): Partial<Record<Resource, number>> {
  const out: Partial<Record<Resource, number>> = {};
  for (const s of samples) for (const r of RESOURCES) { const v = s[r]; if (v != null && (out[r] == null || v > out[r]!)) out[r] = v; }
  return out;
}

/** Headroom is the fraction of the allowed limit still free: 1 is empty, 0 is at the limit, negative is over. */
export function assessCell(cell: Cell, samples: Sample[], profile: CapacityProfile | null): Assessment {
  if (!profile) return { status: 'unmeasured', headroom: {}, reasons: [`no capacity profile for engine ${cell.engineVersion ?? '?'} / plan ${cell.cellPlan}: capacity is unknown until it is load-tested`] };
  if (!samples.length) return { status: 'unmeasured', headroom: {}, reasons: ['no recent measurements for this cell'] };
  const worst = windowWorst(samples); const headroom: Partial<Record<Resource, number>> = {}; const reasons: string[] = []; let status: Status = 'ok'; let binding: Resource | undefined; let min = Infinity;
  for (const r of RESOURCES) {
    const v = worst[r]; if (v == null) continue; const lim = limitOf(profile, r); const h = (lim - v) / lim; headroom[r] = h; if (h < min) { min = h; binding = r; }
    if (v >= lim) { status = 'saturated'; reasons.push(`${r} ${v} is at or over its limit ${lim}`); }
    else if (v >= warnAt(profile, r) && status !== 'saturated') { status = 'warn'; reasons.push(`${r} ${v} is within one safety margin of its limit ${lim}`); }
  }
  return { status, headroom, binding, reasons };
}
