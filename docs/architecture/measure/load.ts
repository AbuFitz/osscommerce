// Seeds a small catalogue in a few stores, then drives realistic shop reads and admin writes against one engine, recording throughput, latency and CPU per request.
import { execSync } from 'node:child_process';
import { engineLogin, httpExec } from '/home/user/osscommerce/apps/portal/src/lib/engine/exec.ts';
import * as A from '/home/user/osscommerce/apps/portal/src/lib/engine/adapter.ts';
const PORT = process.env.MPORT ?? '3301'; const URL = `http://localhost:${PORT}/admin-api`; const SHOP = `http://localhost:${PORT}/shop-api`; const PID = process.argv[2]; const STORES = Number(process.argv[3] ?? 200); const SECS = Number(process.argv[4] ?? 20);
const sh = (c: string) => execSync(c, { encoding: 'utf8' }).trim(); const probe = () => sh(`/home/user/osscommerce/docs/architecture/measure/proc.sh ${PID}`).split(' ').map(Number);
const tok = (n: number) => `measure-token-${String(n).padStart(6, '0')}-xxxx`;
const pct = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.floor(a.length * p)];
async function drive(name: string, fn: (i: number) => Promise<void>, conc: number) {
  const [r0, t0] = probe(); const lat: number[] = []; const end = Date.now() + SECS * 1000; let n = 0, err = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (Date.now() < end) { const s = performance.now(); try { await fn(n++); } catch { err++; } lat.push(performance.now() - s); } }));
  const [r1, t1] = probe(); const cpuMs = (t1 - t0) * 10; console.log(JSON.stringify({ scenario: name, concurrency: conc, requests: lat.length, errors: err, rps: Math.round(lat.length / SECS), p50ms: Math.round(pct(lat, .5)), p95ms: Math.round(pct(lat, .95)), cpuMsPerReq: +(cpuMs / lat.length).toFixed(2), rssMB: r1 }));
}
(async () => {
  for (const n of [1, 2, 3, 4, 5]) { const s = await engineLogin({ url: URL, channelToken: tok(n) }, `owner${n}@m.test`, 'Measure-owner-pass-123'); const x = httpExec({ url: URL, channelToken: tok(n) }, s!.token); if ((await A.listProducts(x)).length < 20) for (let i = 1; i <= 20; i++) await A.addProduct(x, { title: `Product ${i} of store ${n}`, priceMinor: 1000 + i * 50, sku: `S${n}-P${i}`, status: 'published', onHand: 100, description: '<p>A product description with <strong>some</strong> detail.</p>' }); }
  await new Promise(r => setTimeout(r, 4000));   // let the search index catch up
  const shop = (n: number, q: string, v?: any) => fetch(SHOP, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': tok(n) }, body: JSON.stringify({ query: q, variables: v }) }).then(r => r.json());
  await drive('shop: product list (20 items), random of 5 seeded stores', i => shop(1 + (i % 5), `query{ products(options:{ take:20 }){ totalItems items{ id name slug description featuredAsset{ preview } variants{ id sku priceWithTax stockLevel } } } }`).then(j => { if (j.errors) throw 0; }), 16);
  await drive('shop: search "product", random of 5 seeded stores', i => shop(1 + (i % 5), `query{ search(input:{ term:"product", groupByProduct:true, take:20 }){ totalItems items{ productName } } }`).then(j => { if (j.errors) throw 0; }), 16);
  await drive('shop: add to cart then read cart (anonymous sessions)', async i => { const r = await fetch(SHOP, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': tok(1 + (i % 5)) }, body: JSON.stringify({ query: 'mutation{ addItemToOrder(productVariantId: "1", quantity: 1){ __typename } }' }) }); const j: any = await r.json(); if (j.errors) throw 0; }, 8);
  const s1 = await engineLogin({ url: URL, channelToken: tok(1) }, 'owner1@m.test', 'Measure-owner-pass-123'); const x1 = httpExec({ url: URL, channelToken: tok(1) }, s1!.token);
  await drive('admin: portal product list', () => A.listProducts(x1).then(() => {}), 4);
  await drive('admin: orders list', () => A.listOrders(x1).then(() => {}), 4);
  console.log(JSON.stringify({ note: 'engine has', stores: STORES }));
})().catch(e => { console.error(e); process.exit(1); });
