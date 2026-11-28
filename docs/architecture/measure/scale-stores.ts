// Provisions N stores on one running engine and records time, memory, CPU and database size as the store count grows.
import { execSync } from 'node:child_process';
import { provisionStore } from '/home/user/osscommerce/services/engine/src/cell/provision-store.ts';
const PORT = process.env.MPORT ?? '3301'; const DB = process.env.MDB ?? 'm1'; const URL = `http://localhost:${PORT}/admin-api`; const PID = process.argv[2]; const MAX = Number(process.argv[3] ?? 100); const STEPS = (process.argv[4] ?? '1,10,25,50,100').split(',').map(Number);
const sh = (c: string) => execSync(c, { encoding: 'utf8' }).trim();
const probe = () => { const [rss, ticks] = sh(`/home/user/osscommerce/docs/architecture/measure/proc.sh ${PID}`).split(' ').map(Number); return { rss, ticks, db: sh(`psql -h /var/tmp/pg -p 5544 -U postgres ${DB} -Atc "select pg_database_size('${DB}')/1024/1024"`) }; };
(async () => {
  const login = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'mutation($u:String!,$p:String!){ login(username:$u,password:$p){ __typename } }', variables: { u: 'ops', p: 'ops-long-random-pass-1' } }) }); const token = login.headers.get('vendure-auth-token')!;
  const x = async (query: string, variables?: any) => { const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }) }); const j: any = await r.json(); if (j.errors) throw new Error(j.errors[0].message); return j.data; };
  const base = probe(); console.log(JSON.stringify({ stores: 0, ...base })); let n = 0; const times: number[] = [];
  for (const target of STEPS.filter(s => s <= MAX)) {
    while (n < target) { n++; const t = Date.now(); await provisionStore(x, { key: `m${n}`, name: `Merchant ${n}`, channelToken: `measure-token-${String(n).padStart(6, '0')}-xxxx`, owner: { email: `owner${n}@m.test`, password: 'Measure-owner-pass-123', firstName: 'M' } }); times.push(Date.now() - t); }
    await new Promise(r => setTimeout(r, 2000)); const p = probe(); console.log(JSON.stringify({ stores: n, rssMB: p.rss, dbMB: Number(p.db), lastProvisionMs: times.at(-1), avgProvisionMs: Math.round(times.reduce((a, b) => a + b, 0) / times.length) }));
  }
})().catch(e => { console.error(e); process.exit(1); });
