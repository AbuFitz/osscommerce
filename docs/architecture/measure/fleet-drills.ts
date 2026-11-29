// Phase 5 drills on a LOCAL fleet of real engine processes with real PostgreSQL databases, driven by the real orchestrator.
// Run from services/engine:  npx tsx ../../docs/architecture/measure/fleet-drills.ts   (writes fleet-drills.out.json)
// Everything here is measured on THIS machine (4 vCPU sandbox, engine and database on the same host). It is not Railway or Neon; see docs/architecture/phase-5-validation.md for what that changes.
import fs from 'node:fs'; import path from 'node:path'; import pg from 'pg';
import { Orchestrator, MemRegistry, HttpCellControl, collectCell, checkHealth, assessCell, type Cell } from '../../../packages/cells/src/index.ts';
import { SqlMerchantMover } from '../../../services/engine/src/isolation/mover-adapter.ts';
import { provisionStore } from '../../../services/engine/src/cell/provision-store.ts';
import { engineLogin, httpExec } from '../../../apps/portal/src/lib/engine/exec.ts';
import * as A from '../../../apps/portal/src/lib/engine/adapter.ts';
import { ensureTaxCategories } from '../../../apps/portal/src/lib/engine/catalogue.ts';
import { LocalInfra } from './local-fleet.ts';

const OUT = path.join(import.meta.dirname, 'fleet-drills.out.json'); const R: Record<string, unknown> = { measuredOn: 'local sandbox: 4 vCPU, 16 GB, engine and PostgreSQL on one host, no network between them', at: new Date().toISOString() };
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a); const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : 0; };
const infra = new LocalInfra({ basePort: 3400, rangeSize: 1_000_000, engineVersion: 'v1' }); const reg = new MemRegistry(); const control = new HttpCellControl({ secretFor: infra.secretFor, timeoutMs: 8000 });
const mover = new SqlMerchantMover({ urlFor: infra.urlFor, channelCodeFor: s => `store-${s}` });
const merchantsOf: Record<string, { token: string; email: string; password: string; shopper: string; shopperPassword: string; productIds: string[] }> = {};
const prepare = async (cell: Cell, m: { storeId: string; channelCode: string }) => {
  const lc = infra.cells.get(cell.cellId)!; const url = `${cell.url}/admin-api`; const s = await engineLogin({ url, channelToken: lc.channelToken }, 'ops', lc.superPassword); const op = httpExec({ url, channelToken: lc.channelToken }, s!.token);
  await ensureTaxCategories((q, v) => op(q, v)); const key = m.channelCode.replace(/^store-/, ''); const token = `fleet-${key}-token-${'x'.repeat(10)}`; const email = `owner-${key}@example.com`, password = `Long-owner-pass-${key}-1`;
  await provisionStore((q, v) => op(q, v), { key, name: `Store ${key}`, channelToken: token, owner: { email, password } }); merchantsOf[m.storeId] = { token, email, password, shopper: `shopper-${key}@example.com`, shopperPassword: `Shopper-pass-${key}-1`, productIds: [] };
};
if (process.env.DEBUG_REGISTER) { const origReg = control.registerMerchant.bind(control); control.registerMerchant = async (c, m) => { const rows = await dbq(c, 'select code from channel').catch((e: Error) => e.message); log('register on', c.cellId, c.url, 'db', infra.cells.get(c.cellId)?.db, 'sees', JSON.stringify(rows), 'asking', m.channelCode); return origReg(c, m); }; }
const orch = new Orchestrator({ reg, infra, control, mover, prepare });
const merchantExec = async (cell: Cell, storeId: string) => { const m = merchantsOf[storeId]; const url = `${cell.url}/admin-api`; const s = await engineLogin({ url, channelToken: m.token }, m.email, m.password); return httpExec({ url, channelToken: m.token }, s!.token); };
const shop = (cell: Cell, storeId: string, query: string, variables?: unknown, bearer?: string) => fetch(`${cell.url}/shop-api`, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': merchantsOf[storeId].token, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ query, variables }) }).then(async r => ({ ...(await r.json() as any), token: r.headers.get('vendure-auth-token') ?? undefined, status: r.status }));

async function seed(cell: Cell, storeId: string, products = 40) {
  const x = await merchantExec(cell, storeId); const m = merchantsOf[storeId];
  for (let i = 0; i < products; i++) await A.addProduct(x, { title: `Fleet product ${i} ${storeId}`, priceMinor: 500 + i * 10, sku: `${storeId}-${i}`, status: 'published', onHand: 100 });
  await A.saveCollection(x, { name: `All ${storeId}`, kind: 'rule', contains: 'fleet product' }); await A.createDiscount(x, { code: `SAVE-${storeId}`, kind: 'percent', value: 10 });
  const reg1 = await shop(cell, storeId, `mutation($i:RegisterCustomerInput!){ registerCustomerAccount(input:$i){ __typename } }`, { i: { emailAddress: m.shopper, firstName: 'Fleet', lastName: 'Shopper', password: m.shopperPassword } }); if (reg1.data?.registerCustomerAccount?.__typename !== 'Success') throw new Error('shopper registration failed ' + JSON.stringify(reg1));
  await dbq(cell, `update "user" set verified = true where identifier like 'shopper-%'`);      // the seeded shopper has completed email verification (no mailer here)
  const pre = await shop(cell, storeId, `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename } }`, { u: m.shopper, p: m.shopperPassword }); if (pre.data?.login?.__typename !== 'CurrentUser') throw new Error('seeded shopper cannot sign in: ' + JSON.stringify(pre));
  const variants = (await x(`query{ products(options:{ take: 5 }){ items{ id variants{ id } } } }`)).products.items; m.productIds = variants.map((p: any) => p.variants[0].id);
  const shipId = (await x(`query{ shippingMethods{ items{ id } } }`)).shippingMethods.items[0].id;
  for (let i = 0; i < 5; i++) { const r = await A.createManualOrder(x, { shippingMethodId: shipId, customer: { email: `buyer${i}-${storeId}@example.com`, firstName: 'Buyer', lastName: `${i}` }, items: [{ variantId: m.productIds[i % m.productIds.length], qty: 1 + (i % 2) }], payment: 'cash', address: { fullName: 'Buyer', line1: '1 High St', city: 'Watford', postcode: 'WD24 6SX' } }); if (!r.ok) throw new Error('manual order failed: ' + r.message); }
}
const counts = async (cell: Cell, storeId: string) => { const x = await merchantExec(cell, storeId); const r = await x(`query{ products{ totalItems } orders{ totalItems } customers{ totalItems } promotions{ totalItems } collections{ totalItems } }`); return { products: r.products.totalItems, orders: r.orders.totalItems, customers: r.customers.totalItems, promotions: r.promotions.totalItems, collections: r.collections.totalItems }; };
const dbq = async (cell: Cell, sql: string) => { const c = new pg.Client({ connectionString: infra.urlFor(cell) }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } };

/** One virtual shopper/merchant session mix, as the model assumes: mostly cached-miss reads, some basket changes, a little admin. */
async function workload(cell: Cell, stores: string[], concurrency: number, seconds: number) {
  const lat: number[] = []; let errors = 0, throttled = 0; const end = Date.now() + seconds * 1000; let n = 0; const xs: Record<string, ReturnType<typeof httpExec>> = {}; for (const s of stores) xs[s] = await merchantExec(cell, s);
  await Promise.all(Array.from({ length: concurrency }, async (_, w) => { while (Date.now() < end) {
    const s = stores[(n++ + w) % stores.length]; const t0 = performance.now(); const roll = n % 20; let res: { status: number; errors?: unknown } | undefined;
    try {
      if (roll < 10) res = await shop(cell, s, `query{ products(options:{ take: 20 }){ totalItems items{ id name slug featuredAsset{ preview } variants{ id priceWithTax } } } }`);
      else if (roll < 14) res = await shop(cell, s, `query{ search(input:{ term:"fleet", groupByProduct:true, take:20 }){ totalItems items{ productName } } }`);
      else if (roll < 18) { const a = await shop(cell, s, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v: merchantsOf[s].productIds[n % 5] }); res = a; if (a.token) await shop(cell, s, `query{ activeOrder{ code totalWithTax } }`, undefined, a.token); }
      else { await xs[s](`query{ products(options:{ take: 20 }){ items{ id name } } }`); res = { status: 200 }; }
    } catch { errors++; lat.push(performance.now() - t0); continue; }
    lat.push(performance.now() - t0); if (res.status === 429 || res.status === 503) throttled++; else if (res.status >= 500 || (res as any).errors) errors++;
  } }));
  return { concurrency, seconds, requests: lat.length, rps: Math.round((lat.length / seconds) * 10) / 10, p50ms: pct(lat, 0.5), p95ms: pct(lat, 0.95), p99ms: pct(lat, 0.99), errors, throttled };
}
/** Open loop: requests arrive at a fixed rate whatever the cell does, like real visitors (a closed loop only measures the maximum). */
async function paced(cell: Cell, stores: string[], rps: number, seconds: number) {
  const lat: number[] = []; let errors = 0; const xs: Record<string, ReturnType<typeof httpExec>> = {}; for (const s of stores) xs[s] = await merchantExec(cell, s); const end = Date.now() + seconds * 1000; let n = 0; const inflight: Promise<void>[] = [];
  while (Date.now() < end) { const i = n++; const s = stores[i % stores.length]; inflight.push((async () => { const t0 = performance.now(); try { const roll = i % 20; if (roll < 10) await shop(cell, s, `query{ products(options:{ take: 20 }){ totalItems items{ id name slug featuredAsset{ preview } variants{ id priceWithTax } } } }`); else if (roll < 14) await shop(cell, s, `query{ search(input:{ term:"fleet", groupByProduct:true, take:20 }){ totalItems items{ productName } } }`); else if (roll < 18) { const a = await shop(cell, s, `mutation($v:ID!){ addItemToOrder(productVariantId:$v, quantity:1){ __typename } }`, { v: merchantsOf[s].productIds[i % 5] }); if (a.token) await shop(cell, s, `query{ activeOrder{ code } }`, undefined, a.token); } else await xs[s](`query{ products(options:{ take: 20 }){ items{ id name } } }`); } catch { errors++; } lat.push(performance.now() - t0); })()); await sleep(1000 / rps); }
  await Promise.all(inflight); return { rps, seconds, requests: lat.length, p50ms: pct(lat, 0.5), p95ms: pct(lat, 0.95), p99ms: pct(lat, 0.99), errors };
}
async function observe(cell: Cell, seconds: number, every = 4) {
  const rows: any[] = []; const end = Date.now() + seconds * 1000; while (Date.now() < end) { await sleep(every * 1000); const m = await control.metrics(cell); rows.push({ cpu: m.process.cpuSeconds / m.process.wallSeconds, memoryMB: Math.round(m.process.memoryBytes / 1e6), dbConnections: m.db.connections, dbBytes: m.db.sizeBytes, queue: m.queue.pending, p95: m.latencyP95Ms, errorRate: m.errorRate, merchants: m.merchants }); } return rows;
}

(async () => {
  try {
    log('provision: two shared cells and one dedicated cell');
    const t0 = Date.now(); const spec = (kind: 'shared' | 'dedicated', name: string) => ({ by: 'drill', kind, region: 'local', cellPlan: 'standard', engineVersion: 'v1', name });
    const ops = []; for (const [i, kind] of (['shared', 'shared', 'dedicated'] as const).entries()) { const t = Date.now(); const op = await orch.provisionCell({ ...spec(kind, `c${i}`), key: `p${i}` }); ops.push({ cell: op.cellId, kind, state: op.state, seconds: Math.round((Date.now() - t) / 100) / 10, error: op.error }); if (op.state !== 'succeeded') throw new Error('provision failed: ' + op.error); }
    R.provision = { ops, totalSeconds: Math.round((Date.now() - t0) / 100) / 10, ranges: [...infra.cells.values()].map(c => ({ cell: c.cellId, index: c.index })) };
    const cells = await reg.listCells(); const [c1, c2, c3] = cells; for (const c of [c1, c2]) await reg.patchCell(c.cellId, { acceptsNewMerchants: true });

    log('allocate merchants through the allocator, seed real data'); const place = async (storeId: string, key: string) => { const op = await orch.allocateStore({ key: `alloc-${storeId}`, by: 'drill', storeId, channelCode: `store-${key}`, account: null, publishableKey: '', merchantClass: 'normal', region: 'local', allowUnmeasured: true }); if (op.state !== 'succeeded') throw new Error(`allocate ${storeId}: ${op.error}`); return (await reg.getStore(storeId))!; };
    await reg.setLifecycle?.('x', 'x').catch(() => {}); for (const s of ['mer1', 'mer2', 'mer3']) reg.stores.set(s, { storeId: s, cellId: 'none', lifecycle: 'live' });
    const mer1 = await place('mer1', 'mer1'), mer2 = await place('mer2', 'mer2'); await reg.patchCell(c1.cellId, { acceptsNewMerchants: false }); const mer3 = await place('mer3', 'mer3'); const pl = { mer1, mer2, mer3 };       // cell1 holds mer1 and mer2; mer3 goes to cell2 R.placement = Object.fromEntries(Object.entries(pl).map(([k, v]) => [k, v.cellId]));
    const on = async (id: string) => (await reg.getCell(id))!; for (const [s, st] of Object.entries(pl)) await seed(await on(st.cellId), s); const seeded = { mer1: await counts(await on(pl.mer1.cellId), 'mer1') }; R.seeded = seeded; log('seeded', JSON.stringify(seeded.mer1));

    const cellA = await on(pl.mer1.cellId); const sameCell = Object.entries(pl).filter(([, v]) => v.cellId === cellA.cellId).map(([k]) => k); const flooder = sameCell[0]; const quiet = sameCell[1] ?? sameCell[0];
    if (!process.env.SKIP_LOAD) {
    log('idle: 30 s with no traffic'); await control.metrics(cellA); const q0 = (await dbq(cellA, `select xact_commit+xact_rollback x from pg_stat_database where datname = current_database()`))[0].x; const sampled = new Map<string, number>(); const sampler = (async () => { const c = new pg.Client({ connectionString: infra.urlFor(cellA) }); await c.connect(); const end = Date.now() + 30_000; while (Date.now() < end) { for (const r of (await c.query(`select left(regexp_replace(query, '\\s+', ' ', 'g'), 70) q from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'`)).rows) sampled.set(r.q, (sampled.get(r.q) ?? 0) + 1); await sleep(60); } await c.end(); })();
    const idle = await observe(cellA, 30); await sampler; const q1 = (await dbq(cellA, `select xact_commit+xact_rollback x from pg_stat_database where datname = current_database()`))[0].x;
    R.idle = { cpu: idle.map(r => r.cpu), memoryMB: idle.at(-1).memoryMB, dbConnections: idle.at(-1).dbConnections, transactionsPerSecondAtIdle: Math.round(((q1 - q0) / 30) * 100) / 100, queriesSeenWhileIdle: [...sampled.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8), note: 'transactions per second against the cell database with no traffic: anything above 0 on a polling interval means a scale-to-zero database never sleeps' };

    log('normal: modest traffic, two merchants on one cell'); await control.metrics(cellA);
    const [normalRun, normalObs] = await Promise.all([paced(cellA, sameCell, 10, 40), observe(cellA, 40)]); const idleCpu = R.idle ? (R.idle as any).cpu.slice(0, -1).reduce((a: number, b: number) => a + b, 0) / ((R.idle as any).cpu.length - 1) : 0; const cpuMean = normalObs.reduce((s, r) => s + r.cpu, 0) / normalObs.length;
    R.normal = { stores: sameCell, ...normalRun, cpuMean: +cpuMean.toFixed(3), cpuMsPerRequest: Math.round(((cpuMean - idleCpu) / (normalRun.requests / normalRun.seconds)) * 1000), memoryMB: normalObs.at(-1).memoryMB, dbConnections: Math.max(...normalObs.map(r => r.dbConnections)), note: 'open loop at a fixed rate; cpuMsPerRequest is CPU beyond idle per request of the mixed workload' };
    log('stepped load until the cell saturates'); const steps = []; for (const c of [4, 8, 16, 32, 64]) { await control.metrics(cellA); const [w, o] = await Promise.all([workload(cellA, sameCell, c, 20), observe(cellA, 20, 5)]); const row = { ...w, cpuMean: +(o.reduce((s, r) => s + r.cpu, 0) / o.length).toFixed(3), cpuMax: +Math.max(...o.map(r => r.cpu)).toFixed(3), memoryMB: Math.max(...o.map(r => r.memoryMB)), dbConnections: Math.max(...o.map(r => r.dbConnections)), serverP95: Math.max(...o.map(r => r.p95)), queue: Math.max(...o.map(r => r.queue)) }; steps.push(row); log('step', JSON.stringify(row)); if (row.p95ms > 3000 || row.errors > row.requests * 0.05) break; }
    R.stepped = steps;

    log('noisy neighbour, run 1: permissive per-merchant limits'); const noisyRun = async (label: string) => { await control.metrics(cellA); const [flood, quietRun] = await Promise.all([workload(cellA, [flooder], 96, 20), paced(cellA, [quiet], 4, 20)]); const after = await control.metrics(cellA); return { label, limits: infra.cells.get(cellA.cellId)!.limits, flood, quietRun, usage: after.merchants }; };
    const baseline = await paced(cellA, [quiet], 4, 15); const noisy1 = await noisyRun('permissive (64 concurrent, 500 req/s per merchant: far above what one cell can serve)');
    log('noisy neighbour, run 2: limits derived from the measured capacity'); const perMerchantRps = Math.max(2, Math.floor(((steps.find(s => s.p95ms > 1000) ?? steps.at(-1)!).rps) * 0.2)); await infra.setLimits(cellA.cellId, { maxConcurrent: 4, ratePerSecond: perMerchantRps }); await sleep(2000); for (const s of sameCell) { const m = merchantsOf[s]; void m; }
    const noisy2 = await noisyRun(`derived (4 concurrent, ${perMerchantRps} req/s per merchant = 20% of the measured cell throughput)`); R.noisy = { flooder, quiet, quietBaselineAlone: baseline, runs: [noisy1, noisy2], derivedPerMerchantRps: perMerchantRps };
    }
    log('cell failure: kill -9 the first cell'); const failCell = cellA; const others = (await reg.listCells()).filter(c => c.cellId !== failCell.cellId); const beforeCrash = await counts(failCell, flooder); infra.crash(failCell.cellId); const tf = Date.now(); const policy = { failuresToDown: 3, successesToUp: 2 }; let downAfter = -1;
    for (let i = 1; i <= 6; i++) { const h = await checkHealth({ reg, control }, (await on(failCell.cellId)), policy); if (!h.healthy && downAfter < 0) downAfter = i; await sleep(500); }
    const survivors = []; for (const c of others) survivors.push({ cell: c.cellId, ready: (await control.probe(c)).ready, healthy: (await on(c.cellId)).healthy });
    const lostRes = await shop(failCell, flooder, `query{ products{ totalItems } }`).then(() => 'answered', () => 'connection refused'); await infra.restart(failCell.cellId); let upAfter = -1; for (let i = 1; i <= 6; i++) { const h = await checkHealth({ reg, control }, (await on(failCell.cellId)), policy); if (h.healthy && upAfter < 0) { upAfter = i; break; } await sleep(300); }
    const afterCrash = await counts(await on(failCell.cellId), flooder); R.cellFailure = { markedUnhealthyAfterProbes: downAfter, recoveredAfterProbes: upAfter, survivors, requestToDeadCell: lostRes, dataIntactAfterRestart: JSON.stringify(afterCrash) === JSON.stringify(beforeCrash), before: beforeCrash, after: afterCrash, secondsFromKillToHealthyAgain: Math.round((Date.now() - tf) / 100) / 10 };

    log('database recovery: back up, destroy the database, restore into a new cell, verify'); const victim = await on(pl.mer3.cellId); const before3 = await counts(victim, 'mer3'); const bk = await orch.backupCell({ key: 'bk-victim', by: 'drill', cellId: victim.cellId }); const backup = (await reg.backups(victim.cellId))[0];
    const lc = infra.cells.get(victim.cellId)!; const tdrop = Date.now(); infra.crash(victim.cellId); await sleep(400); await dbq({ ...victim, cellId: victim.cellId } as Cell, 'select 1').catch(() => {}); const drop = new pg.Client({ connectionString: infra.urlFor(c1).replace(/\/[^/]+$/, '/postgres') }); await drop.connect(); await drop.query(`drop database ${lc.db} with (force)`); await drop.end();
    const tr = Date.now(); const rs = await orch.restoreAndVerify({ key: 'rs-victim', by: 'drill', cellId: victim.cellId, backupId: backup.backupId, name: 'restored' }); log('restore', rs.state, rs.error ?? '', JSON.stringify(rs.steps)); if (rs.state !== 'succeeded') throw new Error('restore failed: ' + rs.error); 
    const restoredId = (await reg.getOperation(rs.opId)).cellId ?? [...infra.cells.keys()].at(-1)!; const restored = (await reg.listCells()).find(c => c.state === 'provisioning' && c.cellId !== victim.cellId) ?? (await reg.getCell([...infra.cells.keys()].at(-1)!))!; void restoredId; await reg.patchCell(restored.cellId, { state: 'active', healthy: true, acceptsNewMerchants: true }); const restoredEnv = await counts((await reg.getCell(restored.cellId))!, 'mer3').catch((e: Error) => ({ error: e.message }));
    await reg.assignStore('mer3', restored.cellId); await reg.patchCell(victim.cellId, { state: 'retired', healthy: false, acceptsNewMerchants: false }); infra.cells.delete(victim.cellId);   // the cut-over: routing moves to the restored cell, the lost cell is retired
    R.databaseRecovery = { rtoSecondsFromDatabaseLossToServing: Math.round((Date.now() - tdrop) / 100) / 10, backupState: bk.state, restoreState: rs.state, restoreSeconds: Math.round((Date.now() - tr) / 100) / 10, before: before3, after: restoredEnv, identical: JSON.stringify(before3) === JSON.stringify(restoredEnv), restoreVerified: !!(await reg.backups(victim.cellId))[0].restoreVerifiedAt, error: rs.error ?? null };

    log('merchant migration between two live cells'); const from = await on(pl.mer2.cellId); const toCell = (await reg.listCells()).find(c => c.kind === 'shared' && c.cellId !== from.cellId && c.state === 'active' && c.healthy && infra.cells.has(c.cellId) && infra.cells.get(c.cellId)!.proc?.exitCode == null)!; log('migrating mer2 from', from.cellId, 'to', toCell.cellId); const pre = await counts(from, 'mer2'); const tm = Date.now();
    const mig = await orch.migrateStore({ key: 'mig-m2', by: 'drill', storeId: 'mer2', toCellId: toCell.cellId, channelCode: 'store-mer2', account: null, publishableKey: '' }); const secs = Math.round((Date.now() - tm) / 100) / 10;
    const toNow = await on(toCell.cellId); const post = mig.state === 'succeeded' ? await counts(toNow, 'mer2') : null; const login = mig.state === 'succeeded' ? await shop(toNow, 'mer2', `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename } }`, { u: merchantsOf.mer2.shopper, p: merchantsOf.mer2.shopperPassword }) : null;
    if (mig.state !== 'succeeded') { const dump = async (c: Cell) => dbq(c, `select id, code from channel order by id`).catch((e: Error) => e.message); R.migrationDiagnostics = { source: await dump(from), target: await dump(await on(toCell.cellId)), targetCellRecord: await on(toCell.cellId) }; }
    R.migration = { state: mig.state, error: mig.error ?? null, from: from.cellId, to: toCell.cellId, seconds: secs, before: pre, after: post, identical: JSON.stringify(pre) === JSON.stringify(post), shopperSignsInOnTarget: login?.data?.login?.__typename ?? null, steps: (await reg.getOperation(mig.opId)).steps, routedTo: (await reg.getStore('mer2'))!.cellId };

    log('deploy: a broken build on the canary is rolled back and the rest of the rollout is untouched'); infra.failBoot.add('broken-v2'); const live = (await reg.listCells()).filter(c => c.state === 'active' && c.healthy && c.kind === 'shared' && infra.cells.get(c.cellId)?.proc?.exitCode == null).map(c => c.cellId); const commit = 'abc1234';
    const dep = await orch.deploy({ key: 'dep-bad', by: 'drill', version: 'broken-v2', commit, cellIds: live, evidence: { suite: 'tenant-isolation', commit, passed: true, at: new Date() } }); const versions = Object.fromEntries(live.map(id => [id, infra.cells.get(id)!.version]));
    R.badDeploy = { state: dep.op.state, rolledBack: dep.rolledBack ?? null, deployed: dep.deployed, error: dep.op.error ?? null, versionsAfter: versions, calls: infra.events.filter(e => /deploy|rollback/.test(e)) };
    const good = await orch.deploy({ key: 'dep-good', by: 'drill', version: 'v2', commit: 'def5678', cellIds: live, evidence: { suite: 'tenant-isolation', commit: 'def5678', passed: true, at: new Date() } }); R.goodDeploy = { state: good.op.state, deployed: good.deployed };
    const finalAssess = []; for (const c of await reg.listCells()) finalAssess.push({ cell: c.cellId, state: c.state, healthy: c.healthy });
    R.fleetAtEnd = finalAssess; R.events = infra.events;
  } catch (e) { R.error = e instanceof Error ? e.stack : String(e); log('DRILL FAILED', R.error); }
  finally { fs.writeFileSync(OUT, JSON.stringify(R, null, 1)); log('wrote', OUT); await infra.shutdown(); process.exit(R.error ? 1 : 0); }
})();
