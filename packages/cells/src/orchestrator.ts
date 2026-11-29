import { assessCell } from './capacity.ts';
import { placeMerchant } from './placement.ts';
import type { Cell, MerchantClass } from './types.ts';
import type { CellControl, CellInfra, GateEvidence, GateSource, MerchantMover, Migration, Operation, Registry } from './ports.ts';

export class OrchestrationError extends Error { constructor(message: string, readonly code: string) { super(message); } }
export interface Deps { reg: Registry; infra: CellInfra; control: CellControl; mover: MerchantMover; now?: () => Date; seq?: () => number;
  /** Creates the merchant's channel and its platform-side records on the chosen cell (the operator-side store provisioning). It runs after the cell is chosen and before the merchant is registered, and must be idempotent. */
  prepare?: (cell: Cell, m: { storeId: string; channelCode: string }) => Promise<void> }

/**
 * Cell lifecycle as durable, resumable operations. Every public method is idempotent on its key: a retry returns the same outcome, and a run that crashed resumes from its step log instead of repeating work.
 * Anything that changes state outside the control plane has a compensating action, and a failure rolls back exactly the steps that completed, in reverse.
 */
export class Orchestrator {
  private last = 0;
  constructor(private d: Deps) {}
  private get now() { return (this.d.now ?? (() => new Date()))(); }
  /** Strictly increasing sequence for ordered control calls (a late "open" cannot undo a newer "closed"). */
  private seq() { if (this.d.seq) return this.d.seq(); this.last = Math.max(this.last + 1, this.now.getTime()); return this.last; }
  private async step<T>(op: Operation, name: string, f: () => Promise<T>): Promise<T | undefined> {
    const done = (await this.d.reg.getOperation(op.opId)).steps; if (done.includes(name)) return undefined;
    const r = await f(); await this.d.reg.recordStep(op.opId, name); return r;
  }
  private async run<T>(op: Operation, body: () => Promise<T>, undo: () => Promise<void>): Promise<Operation> {
    if (op.state === 'succeeded' || op.state === 'rolled_back') return op;       // an idempotent retry of a finished operation
    try { await body(); await this.d.reg.finishOperation(op.opId, 'succeeded'); }
    catch (e) { const msg = e instanceof Error ? e.message : String(e); try { await undo(); await this.d.reg.finishOperation(op.opId, 'rolled_back', msg); } catch (u) { await this.d.reg.finishOperation(op.opId, 'failed', `${msg}; rollback also failed: ${u instanceof Error ? u.message : u}`); } }
    return this.d.reg.getOperation(op.opId);
  }
  private async mustCell(id: string): Promise<Cell> { const c = await this.d.reg.getCell(id); if (!c) throw new OrchestrationError(`unknown cell ${id}`, 'unknown_cell'); return c; }

  /** Creates a cell. It is registered as `provisioning`, probed, and only then made `active`. It does NOT accept merchants until it has a capacity profile and an operator or the allocator opens it. */
  async provisionCell(r: { key: string; by: string; kind: Cell['kind']; region: string; cellPlan: string; engineVersion: string; name: string }): Promise<Operation> {
    const op = await this.d.reg.beginOperation('provision', r.key, { params: r, requestedBy: r.by }); let created: string | undefined;
    // the next id range no live cell holds, chosen once and remembered in the operation so a resumed run keeps it
    const range = Number((await this.d.reg.getOperation(op.opId)).params.idRangeIndex ?? ((await this.d.reg.listCells()).filter(c => c.state !== 'retired' && c.state !== 'failed').reduce((m, c) => Math.max(m, c.idRangeIndex ?? 0), 0) + 1)); await this.d.reg.recordStepParam?.(op.opId, 'idRangeIndex', range);
    return this.run(op, async () => {
      const c = await this.step(op, 'infra', async () => { const x = await this.d.infra.provisionCell({ kind: r.kind, region: r.region, cellPlan: r.cellPlan, engineVersion: r.engineVersion, name: r.name, idRangeIndex: range }); created = x.cellId; return x; });
      if (c) await this.d.reg.saveCell({ cellId: c.cellId, url: c.url, channelToken: c.channelToken, kind: r.kind, state: 'provisioning', healthy: false, region: r.region, engineVersion: r.engineVersion, cellPlan: r.cellPlan, databaseRef: c.databaseRef, acceptsNewMerchants: false, idRangeIndex: range });
      const cellId = c?.cellId ?? (await this.d.reg.getOperation(op.opId)).cellId; if (!cellId) throw new OrchestrationError('provision step recorded without a cell', 'inconsistent');
      await this.d.reg.recordStepCell?.(op.opId, cellId);
      const cell = await this.mustCell(cellId); const p = await this.d.control.probe(cell); if (!p.ready) throw new OrchestrationError(`new cell is not ready: ${p.detail ?? 'no detail'}`, 'not_ready');
      await this.step(op, 'activate', async () => { await this.d.reg.patchCell(cellId, { state: 'active', healthy: true }); });
    }, async () => { const id = created ?? (await this.d.reg.getOperation(op.opId)).cellId; if (id) { await this.d.reg.patchCell(id, { state: 'failed', healthy: false, acceptsNewMerchants: false }).catch(() => {}); await this.d.infra.destroyCell(id); } });
  }

  /** Opens a measured, healthy shared cell to new merchants. Refuses without a capacity profile: capacity is measured before it is relied on. */
  async openCell(cellId: string, by: string): Promise<void> {
    const c = await this.mustCell(cellId); if (c.kind !== 'shared') throw new OrchestrationError('only shared cells take many merchants', 'not_shared'); if (c.state !== 'active') throw new OrchestrationError(`cell is ${c.state}`, 'bad_state');
    const a = assessCell(c, await this.d.reg.samples(cellId, 60), (await this.d.reg.profiles()).find(p => p.engineVersion === c.engineVersion && p.cellPlan === c.cellPlan) ?? null);
    if (a.status === 'unmeasured') throw new OrchestrationError(`cell cannot be opened: ${a.reasons[0]}`, 'unmeasured'); if (a.status !== 'ok') throw new OrchestrationError(`cell cannot be opened while ${a.status}: ${a.reasons[0]}`, 'no_headroom');
    await this.d.reg.patchCell(cellId, { acceptsNewMerchants: true }); void by;
  }

  /** Places a new merchant: the measured allocator picks a cell (or provisions one), the merchant is registered on that engine, then routing is assigned. */
  async allocateStore(r: { key: string; by: string; storeId: string; channelCode: string; account: string | null; publishableKey: string; merchantClass: MerchantClass; region: string; dedicatedReason?: string; allowUnmeasured?: boolean; provision?: { cellPlan: string; engineVersion: string } }): Promise<Operation> {
    const op = await this.d.reg.beginOperation('expand', r.key, { storeId: r.storeId, params: { ...r }, requestedBy: r.by }); let registeredOn: Cell | undefined;
    return this.run(op, async () => {
      if (await this.d.reg.getStore(r.storeId).then(s => s && s.cellId && (s.lifecycle !== 'draft'))) { /* already placed by an earlier attempt of this same operation: fall through to the idempotent steps */ }
      const decision = await this.step(op, 'decide', async () => {
        const cells = await this.d.reg.listCells(); const samples: Record<string, Awaited<ReturnType<Registry['samples']>>> = {}; for (const c of cells) samples[c.cellId] = await this.d.reg.samples(c.cellId, 60);
        return placeMerchant({ cells, profiles: await this.d.reg.profiles(), samples, merchantClass: r.merchantClass, region: r.region, dedicatedReason: r.dedicatedReason, allowUnmeasured: r.allowUnmeasured });
      });
      let cellId = (await this.d.reg.getOperation(op.opId)).cellId;
      if (decision && decision.action === 'place') { cellId = decision.cellId; await this.d.reg.recordStepCell?.(op.opId, cellId); }
      else if (decision) {
        if (!r.provision) throw new OrchestrationError(`no cell has room (${decision.action}): ${'reason' in decision ? decision.reason : ''}. Provisioning needs engine version and plan.`, 'needs_cell');
        const p = await this.provisionCell({ key: `${r.key}:cell`, by: r.by, kind: decision.action === 'provision_dedicated' ? 'dedicated' : 'shared', region: r.region, cellPlan: r.provision.cellPlan, engineVersion: r.provision.engineVersion, name: `cell-${r.storeId}` });
        if (p.state !== 'succeeded' || !p.cellId) throw new OrchestrationError(`could not provision a cell: ${p.error ?? p.state}`, 'provision_failed'); cellId = p.cellId; await this.d.reg.recordStepCell?.(op.opId, cellId);
        await this.d.reg.patchCell(cellId, { acceptsNewMerchants: true });         // a freshly provisioned cell for this merchant; shared ones are opened to more only after measurement (openCell)
      }
      if (!cellId) throw new OrchestrationError('no cell chosen', 'inconsistent'); const cell = await this.mustCell(cellId); registeredOn = cell;
      if (this.d.prepare) await this.step(op, 'prepare', () => this.d.prepare!(cell, { storeId: r.storeId, channelCode: r.channelCode }));
      await this.step(op, 'register', () => this.d.control.registerMerchant(cell, { storeId: r.storeId, channelCode: r.channelCode, account: r.account, publishableKey: r.publishableKey }));
      await this.step(op, 'assign', () => this.d.reg.assignStore(r.storeId, cellId!));
    }, async () => { /* routing is assigned last, so before that nothing points at the cell; the merchant row on the engine is inert without routing */ void registeredOn; });
  }

  /** Rolls a build out cell by cell, canary first. Refused without proof that the tenant-isolation gate passed on this exact commit. A cell that fails its health check is rolled back and the rollout STOPS: later cells are never touched. */
  async deploy(r: { key: string; by: string; version: string; commit: string; cellIds: string[]; evidence: GateEvidence | null; maxEvidenceAgeHours?: number }): Promise<{ op: Operation; deployed: string[]; rolledBack?: string }> {
    const ev = r.evidence; if (!ev || ev.suite !== 'tenant-isolation' || !ev.passed || ev.commit !== r.commit) throw new OrchestrationError('deployment refused: the tenant-isolation gate has not passed on this exact commit', 'gate_not_passed');
    if (r.maxEvidenceAgeHours != null && this.now.getTime() - ev.at.getTime() > r.maxEvidenceAgeHours * 3_600_000) throw new OrchestrationError('deployment refused: the tenant-isolation evidence is too old', 'gate_stale');
    const op = await this.d.reg.beginOperation('deploy', r.key, { params: { version: r.version, commit: r.commit, cellIds: r.cellIds }, requestedBy: r.by }); const deployed: string[] = []; let rolledBack: string | undefined;
    const final = await this.run(op, async () => {
      for (const id of r.cellIds) {
        const c = await this.mustCell(id); if (c.state !== 'active') throw new OrchestrationError(`cell ${id} is ${c.state}`, 'bad_state');
        const prev = await this.step(op, `backup:${id}`, async () => { const b = await this.d.infra.backup(id); await this.d.reg.addBackup({ cellId: id, kind: 'pre_deploy', ref: b.ref, takenAt: this.now }); });
        void prev; let previous = '';
        await this.step(op, `deploy:${id}`, async () => { previous = (await this.d.infra.deploy(id, r.version)).previous; });
        const health = await this.d.control.probe(c);
        if (!health.ready || (health.version && health.version !== r.version)) {
          await this.d.infra.rollbackTo(id, previous || c.engineVersion || ''); rolledBack = id; await this.d.reg.patchCell(id, { engineVersion: c.engineVersion });
          throw new OrchestrationError(`cell ${id} failed its health check after deploying ${r.version} (${health.detail ?? `reports ${health.version}`}); rolled back and the rollout stopped. Cells after it were not touched.`, 'health_failed');
        }
        await this.d.reg.patchCell(id, { engineVersion: r.version }); deployed.push(id); await this.d.reg.recordStep(op.opId, `healthy:${id}`);
      }
    }, async () => { /* the failed cell was already rolled back inside the loop; cells that deployed and passed stay on the new version */ });
    return { op: final, deployed, rolledBack };
  }

  async backupCell(r: { key: string; by: string; cellId: string; kind?: 'scheduled' | 'manual' }): Promise<Operation> {
    const op = await this.d.reg.beginOperation('backup', r.key, { cellId: r.cellId, requestedBy: r.by });
    return this.run(op, async () => { await this.step(op, 'backup', async () => { const b = await this.d.infra.backup(r.cellId); await this.d.reg.addBackup({ cellId: r.cellId, kind: r.kind ?? 'manual', ref: b.ref, takenAt: this.now }); }); }, async () => {});
  }
  /** Restores a backup into a NEW cell (never over the live one) and proves it: the cell must come up and answer its readiness probe before the backup is marked restore-verified. */
  async restoreAndVerify(r: { key: string; by: string; cellId: string; backupId: string; name: string }): Promise<Operation> {
    const src = await this.mustCell(r.cellId); const bk = (await this.d.reg.backups(r.cellId)).find(b => b.backupId === r.backupId); if (!bk) throw new OrchestrationError('unknown backup for this cell', 'unknown_backup');
    const op = await this.d.reg.beginOperation('restore', r.key, { cellId: r.cellId, params: { backupId: r.backupId }, requestedBy: r.by }); let made: string | undefined;
    return this.run(op, async () => {
      const t = await this.step(op, 'restore', async () => { const x = await this.d.infra.restore(bk.ref, { kind: src.kind, region: src.region ?? '', cellPlan: src.cellPlan, engineVersion: src.engineVersion ?? '', name: r.name, idRangeIndex: src.idRangeIndex ?? 0 }); made = x.cellId; return x; });
      if (t) await this.d.reg.saveCell({ cellId: t.cellId, url: t.url, channelToken: t.channelToken, kind: src.kind, state: 'provisioning', healthy: false, region: src.region, engineVersion: src.engineVersion, cellPlan: src.cellPlan, databaseRef: t.databaseRef, acceptsNewMerchants: false, idRangeIndex: src.idRangeIndex });
      const id = t?.cellId ?? made; if (!id) throw new OrchestrationError('restore recorded without a cell', 'inconsistent');
      const probe = await this.d.control.probe(await this.mustCell(id)); if (!probe.ready) throw new OrchestrationError(`restored cell did not become ready: ${probe.detail ?? ''}`, 'restore_not_ready');
      await this.d.reg.markRestoreVerified(r.backupId);
    }, async () => { if (made) { await this.d.reg.patchCell(made, { state: 'failed' }).catch(() => {}); await this.d.infra.destroyCell(made); } });
  }

  private async gate(cell: Cell, storeId: string, allowed: boolean, reason: string | undefined, source: GateSource) { await this.d.control.setGate(cell, storeId, allowed, reason, source, this.seq()); }
  /** Suspends a merchant: checkout closed on its cell (platform source, independent of the merchant's own pause and of Stripe), lifecycle recorded. Reversible. */
  async suspendStore(r: { key: string; by: string; storeId: string; reason: string }): Promise<Operation> {
    const s = await this.d.reg.getStore(r.storeId); if (!s) throw new OrchestrationError('unknown store', 'unknown_store'); const cell = await this.mustCell(s.cellId);
    const op = await this.d.reg.beginOperation('suspend_store', r.key, { storeId: r.storeId, cellId: cell.cellId, params: { reason: r.reason }, requestedBy: r.by });
    return this.run(op, async () => { await this.step(op, 'gate', () => this.gate(cell, r.storeId, false, r.reason.slice(0, 200), 'platform')); await this.step(op, 'lifecycle', () => this.d.reg.setLifecycle(r.storeId, 'suspended')); }, async () => { await this.gate(cell, r.storeId, true, undefined, 'platform').catch(() => {}); });
  }
  async reactivateStore(r: { key: string; by: string; storeId: string }): Promise<Operation> {
    const s = await this.d.reg.getStore(r.storeId); if (!s) throw new OrchestrationError('unknown store', 'unknown_store'); const cell = await this.mustCell(s.cellId);
    const op = await this.d.reg.beginOperation('reactivate_store', r.key, { storeId: r.storeId, cellId: cell.cellId, requestedBy: r.by });
    return this.run(op, async () => { await this.step(op, 'lifecycle', () => this.d.reg.setLifecycle(r.storeId, 'live')); await this.step(op, 'gate', () => this.gate(cell, r.storeId, true, undefined, 'platform')); }, async () => { await this.d.reg.setLifecycle(r.storeId, 'suspended').catch(() => {}); });
  }

  /**
   * Moves one merchant between cells with no loss and a way back. Order matters: back up both sides, register the merchant on the target (closed), freeze the source (read-only), copy, VERIFY, and only then switch routing in one
   * database transaction; the target opens last. A failure before the switch restores the source and removes the copy; a failure after it puts routing back. The source keeps its data until `purgeMigratedSource` is run separately.
   */
  async migrateStore(r: { key: string; by: string; storeId: string; toCellId: string; channelCode: string; account: string | null; publishableKey: string }): Promise<Operation> {
    const s = await this.d.reg.getStore(r.storeId); if (!s) throw new OrchestrationError('unknown store', 'unknown_store'); const from = await this.mustCell(s.cellId); const to = await this.mustCell(r.toCellId);
    if (from.cellId === to.cellId) throw new OrchestrationError('the merchant is already on that cell', 'same_cell'); if (to.state !== 'active' || !to.healthy) throw new OrchestrationError(`target cell is ${to.state}${to.healthy ? '' : ' and unhealthy'}`, 'bad_target');
    if (to.kind === 'dedicated' && (await this.d.reg.storesOn(to.cellId)).length) throw new OrchestrationError('a dedicated cell already has its merchant', 'dedicated_full');
    const op = await this.d.reg.beginOperation('migrate_store', r.key, { storeId: r.storeId, cellId: from.cellId, params: { to: to.cellId }, requestedBy: r.by });
    let mig: Migration | undefined; const flags = { registered: false, frozen: false, copied: false, switched: false };
    const doneSteps = async () => (await this.d.reg.getOperation(op.opId)).steps;
    return this.run(op, async () => {
      mig = (await this.d.reg.getOperation(op.opId)).params.migrationId ? await this.d.reg.getMigration(String((await this.d.reg.getOperation(op.opId)).params.migrationId)) : await this.d.reg.createMigration(r.storeId, from.cellId, to.cellId, op.opId);
      await this.d.reg.recordStepParam?.(op.opId, 'migrationId', mig.migrationId); const id = mig.migrationId;
      for (const c of [from, to]) await this.step(op, `backup:${c.cellId}`, async () => { const b = await this.d.infra.backup(c.cellId); await this.d.reg.addBackup({ cellId: c.cellId, kind: 'pre_migration', ref: b.ref, takenAt: this.now }); });
      await this.step(op, 'freeze-source', async () => { await this.gate(from, r.storeId, false, 'migration in progress', 'migration'); flags.frozen = true; await this.d.reg.setMigration(id, 'source_frozen'); });
      await this.step(op, 'copy', async () => { flags.copied = true; await this.d.mover.copy(from, to, r.storeId); await this.d.reg.setMigration(id, 'copied'); });
      // the copy creates the merchant's channel on the target, so it can only be registered (and closed) after it
      await this.step(op, 'register-target', async () => { flags.registered = true; await this.d.control.registerMerchant(to, { storeId: r.storeId, channelCode: r.channelCode, account: r.account, publishableKey: r.publishableKey }); await this.gate(to, r.storeId, false, 'migration in progress', 'migration'); await this.d.reg.setMigration(id, 'target_ready'); });
      await this.step(op, 'verify', async () => { const rep = await this.d.mover.verify(from, to, r.storeId); if (!rep.ok) throw new OrchestrationError(`the copy does not match the source: ${rep.mismatches.slice(0, 5).join('; ')}`, 'verify_failed'); await this.d.reg.setMigration(id, 'verified', { counts: rep.counts }); });
      await this.step(op, 'switch', async () => { await this.d.reg.switchStoreCell(id); flags.switched = true; });
      await this.step(op, 'reindex-target', () => this.d.control.reindex(to, r.storeId));
      await this.step(op, 'open-target', async () => { await this.gate(to, r.storeId, true, undefined, 'migration'); });
      await this.step(op, 'complete', async () => { await this.d.reg.setMigration(id, 'completed'); });
      void doneSteps;
    }, async () => {
      // compensate in reverse, using what the step log says actually happened (a resumed run has fresh flags, so the log decides)
      const steps = await doneSteps(); const has = (n: string) => steps.includes(n); const id = mig?.migrationId ?? String((await this.d.reg.getOperation(op.opId)).params.migrationId ?? '');
      if (has('switch')) await this.d.reg.revertStoreCell(id);
      if (has('copy') || flags.copied) await this.d.mover.discard(to, r.storeId);
      if (has('freeze-source') || flags.frozen) await this.gate(from, r.storeId, true, undefined, 'migration');
      if (has('register-target') || flags.registered) await this.gate(to, r.storeId, false, 'migration rolled back', 'migration').catch(() => {});
      if (id && !has('switch')) await this.d.reg.setMigration(id, 'rolled_back');
    });
  }
  /** Removes the merchant's data from the old cell. Separate, explicit and never automatic: until it runs, the old cell is the way back. */
  async purgeMigratedSource(r: { migrationId: string; by: string; approved: boolean }): Promise<void> {
    if (!r.approved) throw new OrchestrationError('purging a source copy requires explicit approval', 'approval_required');
    const m = await this.d.reg.getMigration(r.migrationId); if (m.state !== 'completed') throw new OrchestrationError(`migration is ${m.state}`, 'bad_state');
    const s = await this.d.reg.getStore(m.storeId); if (!s || s.cellId !== m.toCell) throw new OrchestrationError('the merchant is not on the target cell: refusing to remove the source', 'unsafe');
    await this.d.mover.discard(await this.mustCell(m.fromCell), m.storeId);
  }

  /** A cell can be retired only when it holds no merchant. */
  async retireCell(r: { key: string; by: string; cellId: string }): Promise<Operation> {
    const c = await this.mustCell(r.cellId); if ((await this.d.reg.storesOn(c.cellId)).length) throw new OrchestrationError('the cell still holds merchants', 'not_empty');
    const op = await this.d.reg.beginOperation('retire', r.key, { cellId: r.cellId, requestedBy: r.by });
    return this.run(op, async () => { await this.step(op, 'close', () => this.d.reg.patchCell(r.cellId, { state: 'draining', acceptsNewMerchants: false })); await this.step(op, 'destroy', () => this.d.infra.destroyCell(r.cellId)); await this.step(op, 'retire', () => this.d.reg.patchCell(r.cellId, { state: 'retired', healthy: false })); }, async () => {});
  }
}
