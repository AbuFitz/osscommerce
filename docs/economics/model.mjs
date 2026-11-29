// OneSimpleCommerce unit economics. Run: node docs/economics/model.mjs > docs/economics/results.md
// Pricing is CONFIRMED (28 Nov 2026): £39 per month and a £479 one-off build fee. No transaction fee is assumed.
// Every input is labelled: [V] vendor list price (checked 28 Nov 2026, sources in docs/architecture/2026-11-tenancy-and-cell-architecture.md), [M] measured on a real Vendure 3.8.2 engine
// in this repository on a 4-vCPU / 16 GB Linux sandbox with local Postgres 16 (docs/architecture/measure/*.out.txt), [A] assumption to be replaced with pilot data.
const FX = 0.79;                                     // [A] USD -> GBP
const usd = n => n * FX;
const PRICE = { monthlyGBP: 39, buildGBP: 479 };     // confirmed

const R = {   // vendor prices (USD) [V]
  railwayGBmonth: 10, railwayVcpuMonth: 20, railwayEgressGB: 0.05,
  neonCUhour: 0.106, neonStorageGBmonth: 0.35, neonHistoryGBmonth: 0.20,
  upstashFixed250: 10,
  r2GBmonth: 0.015,
  vercelPro: 20, vercelSeats: 2, vercelSeatPrice: 20,
  sentry: 26,
  resend: n => (n <= 50_000 ? 20 : n <= 100_000 ? 35 : n <= 200_000 ? 160 : 160 + Math.ceil((n - 200_000) / 1000) * 0.8),
};

// Per-request CPU cost of one engine process, milliseconds of CPU per request [M] (docs/architecture/measure/load.out.txt)
const CPU_MS_LOCAL = { shopProductList: 48, shopSearch: 2, shopCart: 25, adminProductList: 75, adminSmall: 2 };
// Calibration from the fleet drill (docs/architecture/measure/fleet-drills.out.json): a mixed workload at a fixed 10 requests/s cost 35 ms of CPU per request through the real HTTP stack, against 19.9 ms predicted by the
// per-request figures above, so every per-request figure is scaled by the ratio (1.76). [M]
const CPU_CALIBRATION = 35 / 19.85;
const CPU_MS = Object.fromEntries(Object.entries(CPU_MS_LOCAL).map(([k, v]) => [k, v * CPU_CALIBRATION]));
// Engine process: resident memory and idle CPU [M]
const ENGINE = { idleGB: 0.318, optimisedGB: 0.230, idleVcpu: 0.005, perMerchantMB: 2, perMerchantLoadedMB: 2.5 };
// One merchant's workload [A]; per-request costs are [M]. Day = uncached reads reaching the engine (the CDN absorbs the rest).
const WORK = {
  normal: { productList: 1500, search: 3000, cart: 100, checkout: 150, admin: 200 },      // per day: a small shop, ~15 orders a day
  peakFactor: 10, peakHours: 2, peakShareOfMerchants: 0.05,                                 // a sale day: 10x traffic for 2 hours, 5% of merchants at once [A]
};
const cpuSecPerDay = w => (w.productList * CPU_MS.shopProductList + w.search * CPU_MS.shopSearch + w.cart * CPU_MS.shopCart + w.checkout * CPU_MS.shopCart + w.admin * CPU_MS.adminProductList) / 1000;
const NORMAL_VCPU = cpuSecPerDay(WORK.normal) / 86400;                                        // average, per merchant
const PEAK_VCPU = (cpuSecPerDay(WORK.normal) * WORK.peakFactor) / (WORK.peakHours * 3600);    // per merchant while peaking

const A = {   // assumptions [A]
  dbActiveHoursPerDay: { low: 1.5, mid: 6, high: 24 },        // how long a dedicated Neon database is awake. 24 = the queue or a scheduler keeps it awake.
  dbCU: 0.25, merchantGB: 0.5, merchantHistoryGB: 0.5,        // per merchant data, backups held as Neon history
  emailsPerMerchantMonth: 600, imagesGBPerMerchant: 1, egressGBPerMerchantMonth: 2,
  vercelUsagePerMerchantUSD: 0.5,                              // storefront hosting usage beyond the platform credit
  obsPerMerchantUSD: 0.02, backupDumpsPerMerchantUSD: 0.01,    // nightly dump to R2 + log/metric volume
  cellApiReplicas: 2, cellApiGB: 1.5, cellApiVcpuReserved: 1, cellWorkerGB: 0.5, cellWorkerVcpu: 0.1, cellDbCU: 1, cellRedis: 10,
  dedicatedShareOfHybrid: 0.02, dedicatedGB: 1.0, dedicatedDbCU: 0.5,
  controlPlane: { dbCU: 0.5, dbGB: 5, gatewayReplicas: 2, gatewayGB: 0.3, workerGB: 0.5, vcpu: 0.1 },
  contingency: 0.15,
};

const railway = (gb, vcpu) => usd(gb * R.railwayGBmonth + vcpu * R.railwayVcpuMonth);
const neon = (cu, hours, gb, histGB) => usd(cu * hours * R.neonCUhour * 30 + gb * R.neonStorageGBmonth + histGB * R.neonHistoryGBmonth);
const perMerchantShared = n => usd(A.imagesGBPerMerchant * R.r2GBmonth + A.egressGBPerMerchantMonth * R.railwayEgressGB + A.vercelUsagePerMerchantUSD + A.obsPerMerchantUSD + A.backupDumpsPerMerchantUSD) * n
  + usd(R.resend(n * A.emailsPerMerchantMonth));
const fixedPlatform = n => { const c = A.controlPlane; const gw = c.gatewayReplicas + Math.floor(n / 1000), wk = 1 + Math.floor(n / 2000), cu = c.dbCU + n / 2000, gb = c.dbGB + n * 0.002;   // control plane grows with merchants [A]
  return railway(gw * c.gatewayGB + wk * c.workerGB, c.vcpu * (gw + wk + 1)) + neon(cu, 730 / 30, gb, gb) + usd(R.vercelPro + R.vercelSeats * R.vercelSeatPrice) + usd(R.sentry * (n >= 1000 ? 3 : n >= 100 ? 1.5 : 1)) + usd(R.upstashFixed250); };

// A: one engine process and one Neon database per merchant (what ADR 0001 describes). redundancy=false: a single instance, restart = downtime. true: two replicas.
function dedicated(n, dbHours, { redundancy = false, optimised = false } = {}) {
  const gb = optimised ? ENGINE.optimisedGB : ENGINE.idleGB; const replicas = redundancy ? 2 : 1;
  const engine = railway(gb * replicas, (ENGINE.idleVcpu + NORMAL_VCPU) * replicas);
  const db = neon(A.dbCU, dbHours, A.merchantGB, A.merchantHistoryGB);
  const redis = usd(R.upstashFixed250) / 50;                    // one small Redis per 50 merchants (queue prefixes) [A]
  return { compute: engine * n, database: db * n, queueAndCache: redis * n, shared: perMerchantShared(n) + fixedPlatform(n) };
}
// B: shared cells (merchant-scoped identity proof of concept). A cell = API replicas + worker + one Postgres + Redis, hosting up to cellMerchantCap merchants.
function sharedCells(n, { dedicatedShare = 0 } = {}) {
  const shared = Math.round(n * (1 - dedicatedShare)); const dedicatedN = n - shared;
  const memCap = Math.floor((A.cellApiGB - ENGINE.idleGB) * 1024 / ENGINE.perMerchantLoadedMB);                                       // memory-bound merchants per API replica [M-derived]
  const peakCap = Math.floor((A.cellApiVcpuReserved * A.cellApiReplicas) / (WORK.peakShareOfMerchants * PEAK_VCPU));                  // merchants whose simultaneous peaks fit the CPU reserved
  // NO assumed merchant count: the bound is whichever MEASURED resource runs out first. Production capacity is set from load-test profiles (docs/architecture/cell-orchestration.md), never from this figure.
  const cap = Math.min(memCap, peakCap); const cells = Math.max(1, Math.ceil(shared / cap));
  const perCell = railway(A.cellApiGB * A.cellApiReplicas + A.cellWorkerGB, ENGINE.idleVcpu * (A.cellApiReplicas + 1) + (NORMAL_VCPU * Math.min(shared, cap)) + A.cellWorkerVcpu)
    + neon(A.cellDbCU, 730 / 30, Math.min(shared, cap) * A.merchantGB, Math.min(shared, cap) * A.merchantHistoryGB);
  const redis = usd(R.upstashFixed250) * cells;
  const dedic = dedicatedN ? dedicatedCost(dedicatedN) : { compute: 0, database: 0, queueAndCache: 0 };
  return { cells, cap, capBy: cap === peakCap ? 'peak CPU' : 'memory', compute: perCell * cells * 0.62 + dedic.compute, database: perCell * cells * 0.38 + dedic.database, queueAndCache: redis + dedic.queueAndCache, shared: perMerchantShared(n) + fixedPlatform(n) };
}
const dedicatedCost = n => ({ compute: railway(A.dedicatedGB * 2, (ENGINE.idleVcpu + NORMAL_VCPU) * 2) * n, database: neon(A.dedicatedDbCU, 730 / 30, A.merchantGB * 8, A.merchantHistoryGB * 8) * n, queueAndCache: usd(R.upstashFixed250) / 10 * n });

const total = c => (c.compute + c.database + c.queueAndCache + c.shared) * (1 + A.contingency);
// Peak: extra compute while 5% of merchants run 10x traffic for 2 hours, on the day, per month if it happens 4 days a month [A]
const peakExtra = n => usd(((R.railwayVcpuMonth) / (730 * 3600)) * (n * WORK.peakShareOfMerchants * PEAK_VCPU * WORK.peakHours * 3600 * 4));
const f = x => '£' + Math.round(x).toLocaleString('en-GB');
const f2 = x => '£' + x.toFixed(2);
const out = [];
out.push('# Infrastructure economics (generated by model.mjs)\n');
out.push(`Confirmed pricing: **£${PRICE.monthlyGBP}/month and a £${PRICE.buildGBP} one-off build fee**. No transaction fee is assumed. Costs below are infrastructure only: no support labour, no payment-processor fees (those belong to the merchant), no VAT.\n`);
out.push('## Measured workload (this repository, real engine)\n');
out.push(`- Engine process idle: **${ENGINE.idleGB * 1000} MB** resident as the Dockerfile runs it (\`npx tsx\`), **${ENGINE.optimisedGB * 1000} MB** as one process; idle CPU **${ENGINE.idleVcpu} vCPU**; boot **2.9 s**. [M]`);
out.push(`- One shared engine with 200 merchants provisioned: resident memory 330 -> 626 MB while creating them, **~800 MB under load**; each merchant took 0.45 s to provision; database stayed ~13 MB (rows only). [M]`);
out.push(`- CPU per request (ms of one core): product list **${CPU_MS.shopProductList}**, search **${CPU_MS.shopSearch}**, add to basket **${CPU_MS.shopCart}**, admin product list **${CPU_MS.adminProductList}**. [M]`);
out.push(`- A small merchant (${WORK.normal.productList} uncached product lists, ${WORK.normal.search} searches, ${WORK.normal.cart} basket changes, ${WORK.normal.checkout} checkout requests, ${WORK.normal.admin} admin requests a day) needs **${NORMAL_VCPU.toFixed(4)} vCPU on average** and **${PEAK_VCPU.toFixed(3)} vCPU** while peaking. [A workload x M cost]\n`);
out.push('## Monthly infrastructure by architecture (normal load, 15% contingency included)\n');
out.push('Dedicated-DB range uses how long each merchant\'s Neon database is awake per day: **low** 1.5 h, **mid** 6 h, **high** 24 h (a polling queue or scheduler keeps it awake all day). [A]\n');
const scales = [10, 50, 100, 500, 1000, 5000];
out.push('| Merchants | A. Engine + DB per merchant, single instance (low / mid / high DB) | A+HA. same, two replicas (mid) | B. Shared cells (cap per cell) | D. Hybrid: shared + 2% dedicated | Revenue/month at £39 |');
out.push('|---:|---|---|---|---|---:|');
for (const n of scales) {
  const a = ['low', 'mid', 'high'].map(k => total(dedicated(n, A.dbActiveHoursPerDay[k])));
  const aha = total(dedicated(n, A.dbActiveHoursPerDay.mid, { redundancy: true })); const b = sharedCells(n); const d = sharedCells(n, { dedicatedShare: A.dedicatedShareOfHybrid });
  out.push(`| ${n.toLocaleString('en-GB')} | ${f(a[0])} / ${f(a[1])} / ${f(a[2])} | ${f(aha)} | ${f(total(b))} (${b.cells} cell${b.cells > 1 ? 's' : ''} of up to ${b.cap}, limited by ${b.capBy}) | ${f(total(d))} | ${f(n * PRICE.monthlyGBP)} |`);
}
out.push('\n## Per merchant per month, and margin against £39\n');
out.push('| Merchants | A single (mid) | A+HA (mid) | B shared cells | D hybrid | B margin | A+HA margin |');
out.push('|---:|---:|---:|---:|---:|---:|---:|');
for (const n of scales) { const a = total(dedicated(n, A.dbActiveHoursPerDay.mid)) / n, aha = total(dedicated(n, A.dbActiveHoursPerDay.mid, { redundancy: true })) / n, b = total(sharedCells(n)) / n, d = total(sharedCells(n, { dedicatedShare: A.dedicatedShareOfHybrid })) / n; out.push(`| ${n.toLocaleString('en-GB')} | ${f2(a)} | ${f2(aha)} | ${f2(b)} | ${f2(d)} | ${Math.round((1 - b / PRICE.monthlyGBP) * 100)}% | ${Math.round((1 - aha / PRICE.monthlyGBP) * 100)}% |`); }
out.push('\n## Idle, normal and peak (per month, architecture B shared cells vs A+HA, mid)\n');
out.push('- **Idle** = every merchant dormant (no orders, no visits): you still pay for the engines and databases that exist.');
out.push('- **Peak** = 5% of merchants at 10x traffic for 2 hours, 4 days a month: extra compute only. [A]\n');
out.push('| Merchants | B idle | B normal | B normal + peak | A+HA idle | A+HA normal | A+HA normal + peak |');
out.push('|---:|---:|---:|---:|---:|---:|---:|');
for (const n of scales) {
  const b = sharedCells(n); const aha = dedicated(n, A.dbActiveHoursPerDay.mid, { redundancy: true });
  const idle = c => (c.compute + c.database + c.queueAndCache + c.shared * 0.35) * (1 + A.contingency);       // storage, platform fees and base compute remain; usage-based items fall away
  out.push(`| ${n.toLocaleString('en-GB')} | ${f(idle(b))} | ${f(total(b))} | ${f(total(b) + peakExtra(n))} | ${f(idle(aha))} | ${f(total(aha))} | ${f(total(aha) + peakExtra(n))} |`);
}
out.push('\n## Breakdown at 500 merchants (B shared cells, normal)\n');
{ const b = sharedCells(500); out.push(`Compute ${f(b.compute)}, databases ${f(b.database)}, Redis ${f(b.queueAndCache)}, shared (control plane, storefront hosting, email, storage, observability, backups, network) ${f(b.shared)}; cells ${b.cells}, up to ${b.cap} merchants each, limited by ${b.capBy}.`); }
{ const n = 500; const e = R.resend(n * A.emailsPerMerchantMonth); out.push(`Email at 500 merchants: ${(n * A.emailsPerMerchantMonth).toLocaleString('en-GB')} messages a month -> Resend about $${e}. R2 images ${f(usd(n * A.imagesGBPerMerchant * R.r2GBmonth))}. Network ${f(usd(n * A.egressGBPerMerchantMonth * R.railwayEgressGB))}.`); }
out.push('\n## One-off build fee\n');
out.push(`£${PRICE.buildGBP} per merchant at signup. At 500 merchants joining over a year that is about ${f(PRICE.buildGBP * 500 / 12)} a month of non-recurring revenue; it is not counted in the margins above. Provisioning a store on a shared engine takes 0.45 s [M]; a dedicated engine and database take minutes of platform time and a few cents of build resources.\n`);
out.push('## What would change these numbers most\n');
out.push('1. Whether dedicated Neon databases ever sleep (mid -> high is a 4x swing on the database line). 2. Memory per engine process (230 vs 318 MB is 28%). 3. Storefront hosting model on Vercel per merchant (assumed $0.50). 4. Real merchant traffic: the workload is an assumption.');
console.log(out.join('\n'));
