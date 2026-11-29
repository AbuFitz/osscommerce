import type { CapacityProfile, Cell, CellKind, MerchantClass, Sample, UsageRow } from './types.ts';

export type OpKind = 'provision' | 'expand' | 'deploy' | 'backup' | 'restore' | 'suspend_store' | 'reactivate_store' | 'migrate_store' | 'retire';
export type OpState = 'planned' | 'running' | 'succeeded' | 'failed' | 'rolled_back';
export interface Operation { opId: string; kind: OpKind; state: OpState; key: string; cellId?: string; storeId?: string; params: Record<string, unknown>; steps: string[]; error?: string; requestedBy: string }
export interface Store { storeId: string; cellId: string; lifecycle: string; region?: string }
export type MigrationState = 'planned' | 'target_ready' | 'source_frozen' | 'copied' | 'verified' | 'switched' | 'completed' | 'rolled_back' | 'failed';
export interface Migration { migrationId: string; storeId: string; fromCell: string; toCell: string; state: MigrationState; opId?: string; checkpoint: Record<string, unknown> }
export interface Backup { backupId: string; cellId: string; kind: 'scheduled' | 'pre_deploy' | 'pre_migration' | 'manual'; ref: string; takenAt: Date; restoreVerifiedAt?: Date }

/** Durable state: the control plane's tables (PgRegistry) or an in-memory stand-in for tests and dry runs (MemRegistry). */
export interface Registry {
  beginOperation(kind: OpKind, key: string, a: { cellId?: string; storeId?: string; params?: Record<string, unknown>; requestedBy: string }): Promise<Operation>;   // idempotent on key
  recordStep(opId: string, step: string): Promise<void>;
  /** Remember which cell an operation is about (set once it is known), and arbitrary small facts a resumed run needs. */
  recordStepCell?(opId: string, cellId: string): Promise<void>; recordStepParam?(opId: string, key: string, value: unknown): Promise<void>;
  finishOperation(opId: string, state: 'succeeded' | 'failed' | 'rolled_back', error?: string): Promise<void>;
  getOperation(opId: string): Promise<Operation>;
  getCell(cellId: string): Promise<Cell | null>; listCells(): Promise<Cell[]>; saveCell(c: Cell): Promise<void>; patchCell(cellId: string, p: Partial<Pick<Cell, 'state' | 'healthy' | 'acceptsNewMerchants' | 'engineVersion'>>): Promise<void>;
  profiles(): Promise<CapacityProfile[]>; samples(cellId: string, sinceMinutes: number): Promise<Sample[]>; usage(cellId: string, windows: number, windowSeconds: number): Promise<UsageRow[][]>;
  getStore(storeId: string): Promise<Store | null>; storesOn(cellId: string): Promise<Store[]>; assignStore(storeId: string, cellId: string): Promise<void>; setLifecycle(storeId: string, lifecycle: string): Promise<void>;
  addBackup(b: Omit<Backup, 'backupId'>): Promise<Backup>; markRestoreVerified(backupId: string): Promise<void>; backups(cellId: string): Promise<Backup[]>;
  createMigration(storeId: string, from: string, to: string, opId: string): Promise<Migration>; getMigration(id: string): Promise<Migration>; setMigration(id: string, state: MigrationState, checkpoint?: Record<string, unknown>): Promise<void>;
  switchStoreCell(migrationId: string): Promise<void>; revertStoreCell(migrationId: string): Promise<void>;
  addSample(cellId: string, s: Sample): Promise<void>; addUsage(cellId: string, at: Date, rows: Omit<UsageRow, 'at'>[]): Promise<void>; recordHealth(cellId: string, checkName: string, ok: boolean, detail?: string): Promise<void>; recentHealth(cellId: string, checkName: string, n: number): Promise<boolean[]>;
}

export interface ProvisionSpec { kind: CellKind; region: string; cellPlan: string; engineVersion: string; name: string; /** Which slice of the id space this cell allocates from. A restore keeps the range of the cell it was restored from. */ idRangeIndex: number }
/** The platform's infrastructure (Railway services, Neon databases). The adapters are NOT enabled without explicit approval; see docs/architecture/cell-orchestration.md. */
export interface CellInfra {
  provisionCell(s: ProvisionSpec): Promise<{ cellId: string; url: string; channelToken: string; databaseRef: string }>;
  destroyCell(cellId: string): Promise<void>;
  deploy(cellId: string, version: string): Promise<{ previous: string }>; rollbackTo(cellId: string, version: string): Promise<void>;
  backup(cellId: string): Promise<{ ref: string }>;
  restore(ref: string, target: ProvisionSpec): Promise<{ cellId: string; url: string; channelToken: string; databaseRef: string }>;
}
export type GateSource = 'payments' | 'merchant' | 'platform' | 'migration';
/** A running cell's own signed control surface (/control/checkout, /control/merchant, /health, /ready). */
export interface CellControl {
  probe(c: Cell): Promise<{ ready: boolean; detail?: string; version?: string }>;
  registerMerchant(c: Cell, m: { storeId: string; channelCode: string; account: string | null; publishableKey: string }): Promise<void>;
  setGate(c: Cell, storeId: string, allowed: boolean, reason: string | undefined, source: GateSource, sequence: number): Promise<void>;
  /** Rebuild the merchant's search index (derived data is not copied between cells). */
  reindex(c: Cell, storeId: string): Promise<void>;
  /** What the cell is carrying and what each merchant on it costs. Reading resets the per-merchant window. */
  metrics(c: Cell): Promise<CellMetricsReport>;
}
export interface CellMetricsReport { at: string; process: { cpuSeconds: number; wallSeconds: number; memoryBytes: number }; db: { connections: number; sizeBytes: number | null }; queue: { pending: number }; latencyP95Ms: number; errorRate: number; windowSeconds: number; merchants: { storeId: string; requests: number; busyMs: number; errors: number; throttled: number }[] }
export interface MoveReport { ok: boolean; counts: Record<string, { source: number; target: number }>; mismatches: string[] }
/** Copies ONE merchant's data between two cells. Implemented at SQL level from the isolation classification (services/engine/src/isolation/mover.ts). */
export interface MerchantMover {
  copy(from: Cell, to: Cell, storeId: string): Promise<void>; verify(from: Cell, to: Cell, storeId: string): Promise<MoveReport>; discard(cell: Cell, storeId: string): Promise<void>;
}
/** Proof that the tenant-isolation gate passed on the exact build being deployed. */
export interface GateEvidence { suite: 'tenant-isolation'; commit: string; passed: boolean; at: Date }
export type { MerchantClass };
