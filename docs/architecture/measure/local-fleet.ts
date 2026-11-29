import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import type { Cell, CellInfra, ProvisionSpec } from '../../../packages/cells/src/index.ts';

/**
 * A fleet of REAL engine processes on this machine, each with its own PostgreSQL database, managed through the same CellInfra port the Railway/Neon adapters will implement. Everything the orchestrator
 * does to a cell (provision, deploy, roll back, back up, restore, destroy) happens to a real process and a real database. It is the stand-in for the platform until a staging run is approved; numbers
 * measured with it are LOCAL (this machine, no network between engine and database), not Railway/Neon.
 */
const ENGINE = path.resolve(import.meta.dirname, '../../../services/engine');
const PG = { host: process.env.TEST_PG_HOST ?? '127.0.0.1', port: Number(process.env.TEST_PG_PORT ?? 5544) };
const psql = (db: string, sql: string) => execSync(`psql -h ${PG.host} -p ${PG.port} -U postgres -d ${db} -v ON_ERROR_STOP=1 -q -At -c ${JSON.stringify(sql)}`, { encoding: 'utf8' }).trim();
export interface LocalCell { cellId: string; index: number; port: number; db: string; secret: string; channelToken: string; superPassword: string; version: string; proc?: ChildProcess; kind: 'shared' | 'dedicated'; log: string; limits: { maxConcurrent: number; ratePerSecond: number } }

export class LocalInfra implements CellInfra {
  cells = new Map<string, LocalCell>(); private n = 0; readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-')); readonly events: string[] = []; failBoot = new Set<string>();
  constructor(private o: { basePort: number; rangeSize: number; engineVersion: string }) {}
  secretFor = (c: Cell) => this.cells.get(c.cellId)!.secret;
  private env(c: LocalCell, version: string) {
    return { ...process.env, APP_ENV: 'development', CELL_ID: c.cellId, CELL_KIND: c.kind, STORE_ID: 'fleet', MODE: 'both', PORT: String(c.port), CHANNEL_TOKEN: c.channelToken, SUPERADMIN_USER: 'ops', SUPERADMIN_PASSWORD: c.superPassword,
      COOKIE_SECRET: this.failBoot.has(version) ? 'too-short' : randomBytes(24).toString('hex'), CONTROL_SECRET: c.secret, DATABASE_URL: `postgres://postgres@${PG.host}:${PG.port}/${c.db}`, STRIPE_SECRET_KEY: 'sk_test_fleet_placeholder_0000000000', STRIPE_WEBHOOK_SECRET: 'whsec_fleet_placeholder_0000000000',
      IDENTITY_SCOPING: 'on', CELL_ID_RANGE_INDEX: String(c.index), CELL_ID_RANGE_SIZE: String(this.o.rangeSize), MERCHANT_EMAIL: `owner@${c.cellId}.example.com`, MERCHANT_PASSWORD: `${c.superPassword}-owner`, MERCHANT_MAX_CONCURRENT: String(c.limits.maxConcurrent), MERCHANT_RATE_PER_SECOND: String(c.limits.ratePerSecond), ENGINE_VERSION: version, NODE_OPTIONS: '' } as NodeJS.ProcessEnv;
  }
  private run(c: LocalCell, args: string[]) { execSync(`npx tsx src/main.ts ${args.join(' ')}`, { cwd: ENGINE, env: this.env(c, c.version), stdio: 'pipe', timeout: 180_000 }); }
  private async start(c: LocalCell, version: string) {
    c.version = version; const out = fs.openSync(c.log, 'a'); c.proc = spawn('npx', ['tsx', 'src/main.ts'], { cwd: ENGINE, env: this.env(c, version), stdio: ['ignore', out, out], detached: true });
    c.proc.on('exit', code => this.events.push(`${c.cellId} exited (${code})`));
  }
  private async waitReady(c: LocalCell, ms = 60_000) { const end = Date.now() + ms; while (Date.now() < end) { if (c.proc?.exitCode != null) throw new Error(`${c.cellId} exited with ${c.proc.exitCode}`); try { const r = await fetch(`http://127.0.0.1:${c.port}/ready`); if (r.ok) return; } catch { /* not up yet */ } await new Promise(r => setTimeout(r, 400)); } throw new Error(`${c.cellId} did not start`); }
  /** The kill used by failure drills: no graceful shutdown. */
  crash(cellId: string) { const c = this.cells.get(cellId)!; if (c.proc?.pid) try { process.kill(-c.proc.pid, 'SIGKILL'); } catch { /* gone */ } }
  /** Restart with different per-merchant allowances (what an operator does when a capacity profile changes). */
  async setLimits(cellId: string, limits: { maxConcurrent: number; ratePerSecond: number }) { this.cells.get(cellId)!.limits = limits; await this.restart(cellId); }
  async restart(cellId: string, version?: string) { const c = this.cells.get(cellId)!; this.crash(cellId); await new Promise(r => setTimeout(r, 500)); await this.start(c, version ?? c.version); await this.waitReady(c); }
  private cell(c: LocalCell) { return { cellId: c.cellId, url: `http://127.0.0.1:${c.port}`, channelToken: c.channelToken, databaseRef: c.db }; }
  private async create(spec: ProvisionSpec, db?: string, restoreFrom?: string) {
    const index = spec.idRangeIndex; const cellId = `cell${++this.n}`; const c: LocalCell = { cellId, index, port: this.o.basePort + this.n, db: db ?? `fleet_${cellId}`, secret: randomBytes(24).toString('base64url'), channelToken: randomBytes(16).toString('hex'), superPassword: randomBytes(12).toString('hex'), version: spec.engineVersion, kind: spec.kind, log: path.join(this.dir, `${cellId}.log`), limits: { maxConcurrent: 64, ratePerSecond: 500 } };
    this.cells.set(cellId, c); psql('postgres', `drop database if exists ${c.db}`); psql('postgres', `create database ${c.db}`);
    if (restoreFrom) execSync(`pg_restore -h ${PG.host} -p ${PG.port} -U postgres -d ${c.db} --no-owner ${JSON.stringify(restoreFrom)}`, { stdio: 'pipe' });
    else { this.run(c, ['migrate:run']); this.run(c, ['ids:range', String(index), String(this.o.rangeSize), '--apply']); this.run(c, ['setup']); }
    await this.start(c, spec.engineVersion); await this.waitReady(c); this.events.push(`${cellId} up on :${c.port}`); return this.cell(c);
  }
  async provisionCell(spec: ProvisionSpec) { return this.create(spec); }
  async destroyCell(cellId: string) { const c = this.cells.get(cellId); if (!c) return; this.crash(cellId); await new Promise(r => setTimeout(r, 300)); psql('postgres', `drop database if exists ${c.db} with (force)`); this.events.push(`${cellId} destroyed`); this.cells.delete(cellId); }
  async deploy(cellId: string, version: string) { const c = this.cells.get(cellId)!; const previous = c.version; this.events.push(`${cellId} deploy ${version}`); this.crash(cellId); await new Promise(r => setTimeout(r, 400)); await this.start(c, version); try { await this.waitReady(c, 25_000); } catch { /* the orchestrator's health check decides */ } return { previous }; }
  async rollbackTo(cellId: string, version: string) { const c = this.cells.get(cellId)!; this.events.push(`${cellId} rollback to ${version}`); this.crash(cellId); await new Promise(r => setTimeout(r, 400)); this.failBoot.delete(c.version); await this.start(c, version); await this.waitReady(c); }
  async backup(cellId: string) { const c = this.cells.get(cellId)!; const ref = path.join(this.dir, `${cellId}-${Date.now()}.dump`); execSync(`pg_dump -h ${PG.host} -p ${PG.port} -U postgres -Fc -f ${JSON.stringify(ref)} ${c.db}`, { stdio: 'pipe' }); this.events.push(`${cellId} backup ${path.basename(ref)}`); return { ref }; }
  async restore(ref: string, spec: ProvisionSpec) { return this.create(spec, undefined, ref); }
  /** Direct database URL for the data mover. */
  urlFor = (c: Cell) => `postgres://postgres@${PG.host}:${PG.port}/${this.cells.get(c.cellId)!.db}`;
  async shutdown() { for (const id of [...this.cells.keys()]) { const c = this.cells.get(id)!; this.crash(id); try { psql('postgres', `drop database if exists ${c.db} with (force)`); } catch { /* ignore */ } } }
}
