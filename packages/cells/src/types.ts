/** Resources a cell is measured on. The set matches the thresholds a capacity profile must carry (migration 0021). */
export const RESOURCES = ['cpu', 'memory', 'db_connections', 'db_size_bytes', 'queue_depth', 'p95_latency_ms', 'error_rate'] as const;
export type Resource = (typeof RESOURCES)[number];
export type MerchantClass = 'idle' | 'normal' | 'peak';

export type CellKind = 'shared' | 'dedicated';
export type CellState = 'provisioning' | 'active' | 'draining' | 'suspended' | 'retired' | 'failed';
export interface Cell { cellId: string; url: string; channelToken: string; kind: CellKind; state: CellState; healthy: boolean; region?: string; engineVersion?: string; cellPlan: string; databaseRef?: string; acceptsNewMerchants: boolean; /** This cell's slice of the id space; unique among live cells. */ idRangeIndex?: number }

/** Measured, with provenance. `thresholds` are saturation points found by load test; `safetyMargin` is applied on top. There are no default values anywhere. */
export interface CapacityProfile {
  profileId: string; engineVersion: string; cellPlan: string; measuredAt: Date; workloadRef: string; safetyMargin: number;
  thresholds: Record<Resource, number>;
  /** Measured load ONE merchant adds, by class, on the resources that scale with merchants. Resources not listed do not grow with merchant count. */
  perMerchant: Record<MerchantClass, Partial<Record<Resource, number>> & { requests?: number; db_ms?: number }>;
}
export type Sample = Partial<Record<Resource, number>> & { at: Date; activeMerchants?: number };
export interface UsageRow { storeId: string; at: Date; requests: number; dbMs: number; errors: number; throttled: number }
