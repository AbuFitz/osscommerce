import pg from 'pg';
import type { Backup, Migration, MigrationState, OpKind, Operation, Registry, Store } from './ports.ts';
import type { CapacityProfile, Cell, Sample, UsageRow } from './types.ts';

/** The control plane's tables, used by the orchestrator through its own database role (`oss_orchestrator`): routing columns of stores, the cell registry, operations, backups, migrations. Never merchant records. */
export class PgRegistry implements Registry {
  private pool: pg.Pool; private role: string;
  constructor(connectionString: string, role = 'oss_orchestrator') {
    this.pool = new pg.Pool({ connectionString, max: 4 });
    // every connection acts as the orchestrator role, set before the pool hands it out
    this.role = role;
  }
  close() { return this.pool.end(); }
  /** One connection per statement with the role set first: nothing runs as the connecting (owner) role. */
  private q = async (text: string, values: unknown[] = []) => { const c = await this.pool.connect(); try { await c.query(`set role ${this.role}`); return await c.query(text, values); } finally { try { await c.query('reset role'); } finally { c.release(); } } };
  private cellOf = (r: any): Cell => ({ cellId: r.cell_id, url: r.url, channelToken: r.channel_token, kind: r.kind, state: r.state, healthy: r.healthy, region: r.region ?? undefined, engineVersion: r.engine_version ?? undefined, cellPlan: r.cell_plan, databaseRef: r.database_ref ?? undefined, acceptsNewMerchants: r.accepts_new_merchants, idRangeIndex: r.id_range_index ?? undefined });
  private opOf = (r: any): Operation => ({ opId: r.op_id, kind: r.kind, state: r.state, key: r.idempotency_key, cellId: r.cell_id ?? undefined, storeId: r.store_id ?? undefined, params: r.params, steps: r.steps, error: r.error ?? undefined, requestedBy: r.requested_by });

  async beginOperation(kind: OpKind, key: string, a: { cellId?: string; storeId?: string; params?: Record<string, unknown>; requestedBy: string }) {
    const ins = await this.q(`insert into cp.cell_operations (kind, state, idempotency_key, cell_id, store_id, params, requested_by) values ($1, 'running', $2, $3, $4, $5, $6) on conflict (idempotency_key) do nothing returning *`, [kind, key, a.cellId ?? null, a.storeId ?? null, JSON.stringify(a.params ?? {}), a.requestedBy]);
    return this.opOf(ins.rows[0] ?? (await this.q(`select * from cp.cell_operations where idempotency_key = $1`, [key])).rows[0]);
  }
  async recordStep(id: string, step: string) { await this.q(`update cp.cell_operations set steps = steps || to_jsonb($2::text), updated_at = now() where op_id = $1 and not (steps ? $2)`, [id, step]); }
  async recordStepCell(id: string, cellId: string) { await this.q(`update cp.cell_operations set cell_id = $2, updated_at = now() where op_id = $1`, [id, cellId]); }
  async recordStepParam(id: string, key: string, value: unknown) { await this.q(`update cp.cell_operations set params = params || jsonb_build_object($2::text, $3::jsonb), updated_at = now() where op_id = $1`, [id, key, JSON.stringify(value)]); }
  async finishOperation(id: string, state: 'succeeded' | 'failed' | 'rolled_back', error?: string) { await this.q(`update cp.cell_operations set state = $2, error = $3, finished_at = now(), updated_at = now() where op_id = $1`, [id, state, error ?? null]); }
  async getOperation(id: string) { return this.opOf((await this.q(`select * from cp.cell_operations where op_id = $1`, [id])).rows[0]); }

  async getCell(id: string) { const r = (await this.q(`select * from cp.cells where cell_id = $1`, [id])).rows[0]; return r ? this.cellOf(r) : null; }
  async listCells() { return (await this.q(`select * from cp.cells order by cell_id`)).rows.map(this.cellOf); }
  async saveCell(c: Cell) {
    await this.q(`insert into cp.cells (cell_id, url, channel_token, mode, kind, state, healthy, region, engine_version, cell_plan, database_ref, accepts_new_merchants, id_range_index) values ($1,$2,$3,'live',$4,$5,$6,$7,$8,$9,$10,$11,$12)
      on conflict (cell_id) do update set url=excluded.url, channel_token=excluded.channel_token, kind=excluded.kind, state=excluded.state, healthy=excluded.healthy, region=excluded.region, engine_version=excluded.engine_version, cell_plan=excluded.cell_plan, database_ref=excluded.database_ref, accepts_new_merchants=excluded.accepts_new_merchants, id_range_index=excluded.id_range_index`,
      [c.cellId, c.url, c.channelToken, c.kind, c.state, c.healthy, c.region ?? null, c.engineVersion ?? null, c.cellPlan, c.databaseRef ?? null, c.acceptsNewMerchants, c.idRangeIndex ?? null]);
  }
  async patchCell(id: string, p: Partial<Pick<Cell, 'state' | 'healthy' | 'acceptsNewMerchants' | 'engineVersion'>>) {
    const col = { state: 'state', healthy: 'healthy', acceptsNewMerchants: 'accepts_new_merchants', engineVersion: 'engine_version' } as const; const keys = Object.keys(p) as (keyof typeof col)[]; if (!keys.length) return;
    const r = await this.q(`update cp.cells set ${keys.map((k, i) => `${col[k]} = $${i + 2}`).join(', ')}, checked_at = now() where cell_id = $1`, [id, ...keys.map(k => p[k])]); if (!r.rowCount) throw new Error('unknown cell');
  }
  async profiles(): Promise<CapacityProfile[]> { return (await this.q(`select * from cp.capacity_profiles`)).rows.map((r: any) => ({ profileId: r.profile_id, engineVersion: r.engine_version, cellPlan: r.cell_plan, measuredAt: r.measured_at, workloadRef: r.workload_ref, safetyMargin: Number(r.safety_margin), thresholds: r.thresholds, perMerchant: r.per_merchant })); }
  async samples(cellId: string, sinceMinutes: number): Promise<Sample[]> { return (await this.q(`select * from cp.cell_metrics where cell_id = $1 and at > now() - make_interval(mins => $2) order by at`, [cellId, sinceMinutes])).rows.map((r: any) => ({ at: r.at, cpu: num(r.cpu), memory: num(r.memory), db_connections: num(r.db_connections), db_size_bytes: num(r.db_size_bytes), queue_depth: num(r.queue_depth), p95_latency_ms: num(r.p95_latency_ms), error_rate: num(r.error_rate), activeMerchants: num(r.active_merchants) })); }
  async usage(cellId: string, windows: number, windowSeconds: number): Promise<UsageRow[][]> {
    const rows = (await this.q(`select * from cp.merchant_usage where cell_id = $1 and at > now() - make_interval(secs => $2) order by at`, [cellId, windows * windowSeconds])).rows; const by = new Map<number, UsageRow[]>();
    for (const r of rows) { const k = r.at.getTime(); (by.get(k) ?? by.set(k, []).get(k)!).push({ storeId: r.store_id, at: r.at, requests: Number(r.requests), dbMs: Number(r.db_ms), errors: Number(r.errors), throttled: Number(r.throttled) }); } return [...by.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
  }
  private storeOf = (r: any): Store => ({ storeId: r.store_id, cellId: r.cell_id, lifecycle: r.lifecycle, region: r.region });
  async getStore(id: string) { const r = (await this.q(`select store_id, cell_id, lifecycle, region from cp.stores where store_id = $1`, [id])).rows[0]; return r ? this.storeOf(r) : null; }
  async storesOn(cellId: string) { return (await this.q(`select store_id, cell_id, lifecycle, region from cp.stores where cell_id = $1 and lifecycle <> 'archived'`, [cellId])).rows.map(this.storeOf); }
  /** The store row is created by store provisioning; this only points it at a cell (the database trigger refuses a retired/draining cell and a second merchant on a dedicated cell). */
  async assignStore(id: string, cellId: string) { const r = await this.q(`update cp.stores set cell_id = $2, updated_at = now() where store_id = $1`, [id, cellId]); if (!r.rowCount) throw new Error('unknown store'); }
  async setLifecycle(id: string, l: string) { const r = await this.q(`update cp.stores set lifecycle = $2::cp.store_lifecycle, updated_at = now() where store_id = $1`, [id, l]); if (!r.rowCount) throw new Error('unknown store'); }
  async addBackup(b: Omit<Backup, 'backupId'>) { const r = (await this.q(`insert into cp.cell_backups (cell_id, kind, ref, taken_at) values ($1,$2,$3,$4) returning *`, [b.cellId, b.kind, b.ref, b.takenAt])).rows[0]; return { backupId: r.backup_id, cellId: r.cell_id, kind: r.kind, ref: r.ref, takenAt: r.taken_at, restoreVerifiedAt: r.restore_verified_at ?? undefined } as Backup; }
  async markRestoreVerified(id: string) { await this.q(`update cp.cell_backups set restore_verified_at = now() where backup_id = $1`, [id]); }
  async backups(cellId: string) { return (await this.q(`select * from cp.cell_backups where cell_id = $1 order by taken_at`, [cellId])).rows.map((r: any) => ({ backupId: r.backup_id, cellId: r.cell_id, kind: r.kind, ref: r.ref, takenAt: r.taken_at, restoreVerifiedAt: r.restore_verified_at ?? undefined }) as Backup); }
  private migOf = (r: any): Migration => ({ migrationId: r.migration_id, storeId: r.store_id, fromCell: r.from_cell, toCell: r.to_cell, state: r.state, opId: r.op_id ?? undefined, checkpoint: r.checkpoint });
  async createMigration(storeId: string, from: string, to: string, opId: string) { return this.migOf((await this.q(`insert into cp.store_migrations (store_id, from_cell, to_cell, op_id) values ($1,$2,$3,$4) returning *`, [storeId, from, to, opId])).rows[0]); }
  async getMigration(id: string) { return this.migOf((await this.q(`select * from cp.store_migrations where migration_id = $1`, [id])).rows[0]); }
  async setMigration(id: string, state: MigrationState, cp?: Record<string, unknown>) { await this.q(`update cp.store_migrations set state = $2, checkpoint = checkpoint || $3::jsonb, updated_at = now() where migration_id = $1`, [id, state, JSON.stringify(cp ?? {})]); }
  async switchStoreCell(id: string) { await this.q(`select cp.switch_store_cell($1)`, [id]); }
  async revertStoreCell(id: string) { await this.q(`select cp.revert_store_cell($1)`, [id]); }
  async addSample(id: string, s: Sample) { await this.q(`insert into cp.cell_metrics (cell_id, at, cpu, memory, db_connections, db_size_bytes, queue_depth, p95_latency_ms, error_rate, active_merchants) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing`, [id, s.at, s.cpu ?? null, s.memory ?? null, s.db_connections ?? null, s.db_size_bytes ?? null, s.queue_depth ?? null, s.p95_latency_ms ?? null, s.error_rate ?? null, s.activeMerchants ?? null]); }
  async addUsage(id: string, at: Date, rows: Omit<UsageRow, 'at'>[]) { for (const r of rows) await this.q(`insert into cp.merchant_usage (cell_id, store_id, at, requests, db_ms, errors, throttled) values ($1,$2,$3,$4,$5,$6,$7) on conflict (cell_id, store_id, at) do update set requests = cp.merchant_usage.requests + excluded.requests, db_ms = cp.merchant_usage.db_ms + excluded.db_ms, errors = cp.merchant_usage.errors + excluded.errors, throttled = cp.merchant_usage.throttled + excluded.throttled`, [id, r.storeId, at, r.requests, r.dbMs, r.errors, r.throttled]); }
  async recordHealth(id: string, name: string, ok: boolean, detail?: string) { await this.q(`insert into cp.cell_health (cell_id, check_name, ok, detail) values ($1,$2,$3,$4)`, [id, name, ok, detail ?? null]); }
  async recentHealth(id: string, name: string, n: number) { return (await this.q(`select ok from cp.cell_health where cell_id = $1 and check_name = $2 order by at desc limit $3`, [id, name, n])).rows.map((r: any) => r.ok as boolean); }
}
const num = (v: unknown) => (v == null ? undefined : Number(v));
