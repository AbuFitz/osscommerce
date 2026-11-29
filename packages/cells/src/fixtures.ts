import type { CapacityProfile, Cell, Sample } from './types.ts';
/** TEST FIXTURES ONLY. These numbers are invented to exercise the logic; they say nothing about real capacity, which comes from load tests (docs/architecture/cell-orchestration.md). */
export const profile = (over: Partial<CapacityProfile> = {}): CapacityProfile => ({
  profileId: 'fixture', engineVersion: 'v1', cellPlan: 'standard', measuredAt: new Date('2026-01-01'), workloadRef: 'fixture', safetyMargin: 0.2,
  thresholds: { cpu: 1, memory: 1000, db_connections: 100, db_size_bytes: 1e9, queue_depth: 500, p95_latency_ms: 1000, error_rate: 0.05 },
  perMerchant: { idle: { cpu: 0.001, memory: 5, db_connections: 0.1 }, normal: { cpu: 0.01, memory: 10, db_connections: 1, requests: 2, db_ms: 20 }, peak: { cpu: 0.05, memory: 20, db_connections: 4, requests: 20, db_ms: 200 } },
  ...over,
});
export const cell = (id: string, over: Partial<Cell> = {}): Cell => ({ cellId: id, url: `https://${id}.example`, channelToken: `${id}-token-0123456789`, kind: 'shared', state: 'active', healthy: true, region: 'eu-west-london', engineVersion: 'v1', cellPlan: 'standard', acceptsNewMerchants: true, ...over });
export const sample = (o: Partial<Sample> = {}): Sample => ({ at: new Date('2026-06-01T00:00:00Z'), cpu: 0.2, memory: 300, db_connections: 20, db_size_bytes: 1e8, queue_depth: 10, p95_latency_ms: 200, error_rate: 0.001, ...o });
