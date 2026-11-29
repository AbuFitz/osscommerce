import type { Backup, CellControl, CellInfra, GateSource, MerchantMover, Migration, MigrationState, MoveReport, OpKind, Operation, ProvisionSpec, Registry, Store } from './ports.ts';
import type { CapacityProfile, Cell, Sample, UsageRow } from './types.ts';

/** In-memory registry with the same rules the control-plane database enforces (one merchant per dedicated cell, one active migration per store, switch only when verified), for tests and dry runs. */
export class MemRegistry implements Registry {
  cells = new Map<string, Cell>(); stores = new Map<string, Store>(); ops = new Map<string, Operation>(); byKey = new Map<string, string>(); migrations = new Map<string, Migration>(); backupList: Backup[] = [];
  profileList: CapacityProfile[] = []; sampleList: Record<string, Sample[]> = {}; usageList: Record<string, UsageRow[][]> = {}; n = 0;
  async beginOperation(kind: OpKind, key: string, a: { cellId?: string; storeId?: string; params?: Record<string, unknown>; requestedBy: string }) {
    const existing = this.byKey.get(key); if (existing) return { ...this.ops.get(existing)! };
    const op: Operation = { opId: `op${++this.n}`, kind, state: 'running', key, cellId: a.cellId, storeId: a.storeId, params: a.params ?? {}, steps: [], requestedBy: a.requestedBy }; this.ops.set(op.opId, op); this.byKey.set(key, op.opId); return { ...op };
  }
  async recordStep(id: string, s: string) { const o = this.ops.get(id)!; if (!o.steps.includes(s)) o.steps.push(s); }
  async recordStepCell(id: string, c: string) { this.ops.get(id)!.cellId = c; }
  async recordStepParam(id: string, k: string, v: unknown) { this.ops.get(id)!.params = { ...this.ops.get(id)!.params, [k]: v }; }
  async finishOperation(id: string, state: 'succeeded' | 'failed' | 'rolled_back', error?: string) { const o = this.ops.get(id)!; o.state = state; o.error = error; }
  async getOperation(id: string) { const o = this.ops.get(id); if (!o) throw new Error('unknown operation'); return { ...o, steps: [...o.steps], params: { ...o.params } }; }
  async getCell(id: string) { const c = this.cells.get(id); return c ? { ...c } : null; } async listCells() { return [...this.cells.values()].map(c => ({ ...c })); }
  async saveCell(c: Cell) { this.cells.set(c.cellId, { ...c }); } async patchCell(id: string, p: Partial<Cell>) { const c = this.cells.get(id); if (!c) throw new Error('unknown cell'); Object.assign(c, p); }
  async profiles() { return this.profileList; } async samples(id: string) { return this.sampleList[id] ?? []; } async usage(id: string) { return this.usageList[id] ?? []; }
  async getStore(id: string) { const s = this.stores.get(id); return s ? { ...s } : null; } async storesOn(cell: string) { return [...this.stores.values()].filter(s => s.cellId === cell && s.lifecycle !== 'archived'); }
  async assignStore(id: string, cellId: string) {
    const c = this.cells.get(cellId); if (!c) throw new Error('unknown cell'); const cur = this.stores.get(id);
    if (!cur || cur.cellId !== cellId) { if (c.state !== 'active') throw new Error(`cell ${cellId} is ${c.state} and does not take merchants`); if (c.kind === 'dedicated' && (await this.storesOn(cellId)).some(s => s.storeId !== id)) throw new Error(`dedicated cell ${cellId} already has its merchant`); }
    this.stores.set(id, { storeId: id, cellId, lifecycle: cur?.lifecycle ?? 'ready', region: cur?.region });
  }
  async setLifecycle(id: string, l: string) { const s = this.stores.get(id); if (!s) throw new Error('unknown store'); s.lifecycle = l; }
  async addBackup(b: Omit<Backup, 'backupId'>) { const x = { ...b, backupId: `bk${++this.n}` }; this.backupList.push(x); return x; } async markRestoreVerified(id: string) { this.backupList.find(b => b.backupId === id)!.restoreVerifiedAt = new Date(); } async backups(cell: string) { return this.backupList.filter(b => b.cellId === cell); }
  async createMigration(storeId: string, from: string, to: string, opId: string) {
    if ([...this.migrations.values()].some(m => m.storeId === storeId && !['completed', 'rolled_back', 'failed'].includes(m.state))) throw new Error('a migration is already active for this store');
    const m: Migration = { migrationId: `mg${++this.n}`, storeId, fromCell: from, toCell: to, state: 'planned', opId, checkpoint: {} }; this.migrations.set(m.migrationId, m); return { ...m };
  }
  async getMigration(id: string) { const m = this.migrations.get(id); if (!m) throw new Error('unknown migration'); return { ...m }; } async setMigration(id: string, state: MigrationState, cp?: Record<string, unknown>) { const m = this.migrations.get(id)!; m.state = state; if (cp) m.checkpoint = { ...m.checkpoint, ...cp }; }
  async switchStoreCell(id: string) { const m = this.migrations.get(id)!; if (m.state !== 'verified') throw new Error(`migration is ${m.state} and cannot be switched`); const t = this.cells.get(m.toCell)!; if (t.state !== 'active' || !t.healthy) throw new Error('target cell is not active and healthy'); const s = this.stores.get(m.storeId)!; if (s.cellId !== m.fromCell) throw new Error('store is no longer on the cell this migration started from'); s.cellId = m.toCell; m.state = 'switched'; }
  async addSample(id: string, s: Sample) { (this.sampleList[id] ??= []).push(s); } async addUsage(id: string, at: Date, rows: Omit<UsageRow, 'at'>[]) { (this.usageList[id] ??= []).push(rows.map(r => ({ ...r, at }))); }
  health: Record<string, boolean[]> = {}; async recordHealth(id: string, name: string, ok: boolean) { (this.health[`${id}/${name}`] ??= []).push(ok); } async recentHealth(id: string, name: string, n: number) { return (this.health[`${id}/${name}`] ?? []).slice(-n).reverse(); }
  async revertStoreCell(id: string) { const m = this.migrations.get(id)!; if (m.state !== 'switched') throw new Error('only a switched migration can be reverted'); this.stores.get(m.storeId)!.cellId = m.fromCell; m.state = 'rolled_back'; }
}

/** Infrastructure fake with fault injection: `failAt` names a call that should throw once. */
export class FakeInfra implements CellInfra {
  calls: string[] = []; version = new Map<string, string>(); destroyed: string[] = []; failAt = new Set<string>(); n = 0;
  private hit(name: string) { this.calls.push(name); if (this.failAt.delete(name)) throw new Error(`injected failure at ${name}`); }
  async provisionCell(s: ProvisionSpec) { this.hit('provisionCell'); const id = `c${++this.n}`; this.version.set(id, s.engineVersion); return { cellId: id, url: `https://${id}.example`, channelToken: `${id}-token-0123456789`, databaseRef: `db-${id}` }; }
  async destroyCell(id: string) { this.hit('destroyCell'); this.destroyed.push(id); }
  async deploy(id: string, v: string) { this.hit(`deploy:${id}`); const previous = this.version.get(id) ?? ''; this.version.set(id, v); return { previous }; }
  async rollbackTo(id: string, v: string) { this.hit(`rollback:${id}`); this.version.set(id, v); }
  async backup(id: string) { this.hit(`backup:${id}`); return { ref: `snap-${id}-${++this.n}` }; }
  async restore(ref: string, s: ProvisionSpec) { this.hit('restore'); const id = `c${++this.n}`; this.version.set(id, s.engineVersion); return { cellId: id, url: `https://${id}.example`, channelToken: `${id}-token-0123456789`, databaseRef: `db-${id}` }; }
}
export class FakeControl implements CellControl {
  gates = new Map<string, { allowed: boolean; reason?: string; seq: number }>(); merchants = new Map<string, Set<string>>(); notReady = new Set<string>(); allNotReady = false; failAt = new Set<string>(); versionOf = (c: Cell) => c.engineVersion; probes: string[] = []; ignoreDeployVersion = false;
  private hit(name: string) { if (this.failAt.delete(name)) throw new Error(`injected failure at ${name}`); }
  async probe(c: Cell) { this.probes.push(c.cellId); this.hit(`probe:${c.cellId}`); const down = this.allNotReady || this.notReady.has(c.cellId); return { ready: !down, detail: down ? 'injected: not ready' : undefined, version: this.versionOf(c) }; }
  async registerMerchant(c: Cell, m: { storeId: string }) { this.hit(`register:${c.cellId}`); (this.merchants.get(c.cellId) ?? this.merchants.set(c.cellId, new Set()).get(c.cellId)!).add(m.storeId); }
  reindexed: string[] = []; async reindex(c: Cell, storeId: string) { this.hit(`reindex:${c.cellId}`); this.reindexed.push(`${c.cellId}/${storeId}`); }
  metricsByCell = new Map<string, import('./ports.ts').CellMetricsReport>(); async metrics(c: Cell) { this.hit(`metrics:${c.cellId}`); const m = this.metricsByCell.get(c.cellId); if (!m) throw new Error('no metrics'); return m; }
  async setGate(c: Cell, storeId: string, allowed: boolean, reason: string | undefined, source: GateSource, sequence: number) { this.hit(`gate:${c.cellId}:${source}:${allowed ? 'open' : 'close'}`); const k = `${c.cellId}/${storeId}/${source}`; const cur = this.gates.get(k); if (cur && sequence < cur.seq) return; this.gates.set(k, { allowed, reason, seq: sequence }); }
  closed(cell: string, store: string, source?: GateSource) { return [...this.gates].some(([k, v]) => k.startsWith(`${cell}/${store}/`) && (!source || k.endsWith(`/${source}`)) && !v.allowed); }
}
/** Data mover fake: each cell holds a map store -> rows. `corrupt` makes the copy differ so verification must catch it. */
export class FakeMover implements MerchantMover {
  data = new Map<string, Map<string, string[]>>(); failAt = new Set<string>(); corrupt = false; discarded: string[] = [];
  seed(cell: string, store: string, rows: string[]) { (this.data.get(cell) ?? this.data.set(cell, new Map()).get(cell)!).set(store, rows); }
  rows(cell: string, store: string) { return this.data.get(cell)?.get(store); }
  async copy(from: Cell, to: Cell, store: string) { if (this.failAt.delete('copy')) throw new Error('injected failure at copy'); const rows = [...(this.rows(from.cellId, store) ?? [])]; if (this.corrupt) rows.pop(); this.seed(to.cellId, store, rows); }
  async verify(from: Cell, to: Cell, store: string): Promise<MoveReport> { if (this.failAt.delete('verify')) throw new Error('injected failure at verify'); const a = this.rows(from.cellId, store) ?? [], b = this.rows(to.cellId, store) ?? []; const ok = a.length === b.length && a.every((x, i) => x === b[i]); return { ok, counts: { rows: { source: a.length, target: b.length } }, mismatches: ok ? [] : [`rows: ${a.length} vs ${b.length}`] }; }
  async discard(cell: Cell, store: string) { this.discarded.push(`${cell.cellId}/${store}`); this.data.get(cell.cellId)?.delete(store); }
}
