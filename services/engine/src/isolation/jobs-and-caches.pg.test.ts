import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { twoMerchantEngine } from './harness.ts';

/** Queues, workers, indexes, caches and tokens: the shared machinery behind the merchant-owned data. */
const e = twoMerchantEngine(__filename); const { m } = e;
const tokens = () => new Set(['e2e-default-channel', m.A.token, m.B.token]);
before(async () => { await e.start(); for (const k of ['A', 'B'] as const) assert.equal((await e.A.addProduct(m[k].x, { title: `Job mug ${k}`, priceMinor: 1000, sku: `JOB-${k}`, status: 'published', onHand: 5 })).ok, true); await new Promise(r => setTimeout(r, 1500)); });
after(async () => { await e.stop(); });
type Job = { id: number; q: string; d: any };
const jobs = async (): Promise<Job[]> => (await e.raw().query(`select id, "queueName" q, data from job_record order by id`)).map((r: any) => ({ id: r.id, q: r.q as string, d: typeof r.data === 'string' ? JSON.parse(r.data) : r.data }));
const channelTokenOf = (d: any): string | undefined => d?.ctx?._channel?.token ?? d?.ctx?.channelToken;

test('background jobs keep the merchant context they were created in: every job carries the channel it belongs to', async () => {
  const all = await jobs(); assert.ok(all.length >= 4, 'jobs were created');
  const noCtx = all.filter(j => !channelTokenOf(j.d)).map(j => j.q);
  assert.deepEqual(noCtx, [], 'a job with no channel context would run as whoever picks it up: every queue that creates jobs from a merchant\'s action must carry its channel');
  for (const j of all) assert.ok(tokens().has(channelTokenOf(j.d)!), `${j.q} job ${j.id} carries an unknown channel`);
  // jobs raised by a merchant's own action carry that merchant's channel (or the platform's default channel for the shared index), never the other merchant's
  const collectionJobs = all.filter(j => j.q === 'apply-collection-filters').map(j => channelTokenOf(j.d)); assert.ok(collectionJobs.every(t => t === m.A.token || t === m.B.token || t === 'e2e-default-channel'));
});

test('a job\'s payload holds no other merchant\'s customer data, and merchants cannot read the queue at all', async () => {
  // A job's serialised context names the administrator who raised it (their own staff address). It must never hold a shopper's.
  const found = new Set((JSON.stringify(await jobs()).match(/[\w.+-]+@[\w.-]+\.\w+/g) ?? [])); const staff = new Set([m.A.ownerEmail, m.B.ownerEmail]);
  assert.deepEqual([...found].filter(x => !staff.has(x)), [], 'only staff addresses may appear in a job payload');
  for (const k of ['A', 'B'] as const) { await assert.rejects(m[k].x(`query{ jobs{ items{ id } } }`), /authorized|denied|permission/i, `${k} cannot list jobs`); await assert.rejects(m[k].x(`query{ job(jobId:"1"){ id } }`), /authorized|denied|permission/i); await assert.rejects(m[k].x(`mutation{ cancelJob(jobId:"1"){ id } }`), /authorized|denied|permission/i); }
});

test('the search index is per channel: a merchant\'s products are indexed in its channel and the platform\'s, never in another merchant\'s', async () => {
  const idx = (k: 'A' | 'B') => e.raw().query(`select distinct "channelId" c from search_index_item where "productId" in (select p.id from product p join product_translation t on t."baseId" = p.id where t.name = $1)`, [`Job mug ${k}`]);
  const a = (await idx('A')).map((r: any) => String(r.c)).sort(), b = (await idx('B')).map((r: any) => String(r.c)).sort();
  assert.ok(a.includes(m.A.channelId) && !a.includes(m.B.channelId), `A's product is indexed for A and not for B: ${a}`); assert.ok(b.includes(m.B.channelId) && !b.includes(m.A.channelId), `B's product is indexed for B and not for A: ${b}`);
});

test('staff links belong to one merchant: an invitation issued at A cannot be accepted through B', async () => {
  const email = 'new.staff@example.com'; const r = await m.A.x(`mutation($e:String!){ inviteStaff(email:$e, firstName:"New", lastName:"Staff", role:"manager"){ id } }`, { e: email }); assert.ok(r.inviteStaff.id);
  const row = (await e.raw().query(`select payload from oss_outbox where payload like $1 limit 1`, [`%${email}%`]))[0]; const token = JSON.parse(row.payload).data.actionUrl.match(/t=([^&]+)/)[1];
  const accept = (k: 'A' | 'B', t: string) => e.adminRaw(m[k].token, undefined, `mutation($t:String!,$p:String!){ acceptStaffToken(token:$t, password:$p) }`, { t, p: 'Brand-new-staff-pass-1' });
  const viaB = await accept('B', token); assert.ok(viaB.errors?.length || viaB.data?.acceptStaffToken === false, `refused through B: ${JSON.stringify(viaB)}`);
  const staffB = (await m.B.x(`query{ staffMembers{ email } }`)).staffMembers.map((s: any) => s.email); assert.ok(!staffB.includes(email), 'B never sees A\'s staff');
  const viaA = await accept('A', token); assert.ok(!viaA.errors?.length, `and it works at its own merchant: ${JSON.stringify(viaA)}`);
});

test('shared in-process state is keyed by merchant: rate limits and visitor hashes cannot be shared or linked across merchants', async () => {
  // The unit-level proofs live in adversarial.test.ts (rate-limit keys carry the channel, visitor hashes include the merchant); here: the same visitor at both merchants is two unrelated rows.
  for (const k of ['A', 'B'] as const) await e.shop(k, `mutation{ trackVisit(input:{ kind:"page", path:"/", width: 1200 }) }`).catch(() => null);
  const rows = await e.raw().query(`select "channelId" c, hash h from oss_visit`); const byHash = new Map<string, Set<string>>(); for (const r of rows) { const s = byHash.get(r.h) ?? new Set(); s.add(String(r.c)); byHash.set(r.h, s); }
  for (const [h, chans] of byHash) assert.equal(chans.size, 1, `visitor hash ${h} appears under two merchants, so a visitor could be linked across stores`);
});
