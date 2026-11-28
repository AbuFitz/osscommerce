import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchCampaign, dispatchWaiting, campaignKey } from './campaigns.ts';
import { FakeClock, MemCampaigns, MemConsent, MemSender, MemSuppression } from './memory.ts';
import { PermanentError, TransientError } from './model.ts';

const S = 'store_1';
function rig(over: { limit?: number; quiet?: { tz: string; from: number; to: number } | null; at?: string } = {}) {
  const store = new MemCampaigns(); const consent = new MemConsent(); const suppression = new MemSuppression(); const sender = new MemSender(); const clock = new FakeClock(new Date(over.at ?? '2026-11-27T12:00:00Z'));
  const deps = { store, consent, suppression, sender, clock, limits: { automationRunsPerMonth: async () => over.limit ?? 1000, quietHours: async () => over.quiet ?? null }, unsubscribeUrl: (s: string, e: string) => `https://w.test/unsubscribe?s=${s}&e=${encodeURIComponent(e)}`, batch: 2 };
  const job = { id: 'c1', name: 'Autumn', subject: 'Hello', preheader: 'Hi', body: 'Body', ctaLabel: '', ctaUrl: '' };
  const add = (emails: string[], agreed: string[] = emails) => { store.add(S, job, emails.map(e => ({ email: e, name: e.split('@')[0] }))); agreed.forEach(e => consent.yes.add(`${S}:${e}`)); };
  return { store, consent, suppression, sender, deps, add, clock };
}
const sentTo = (r: ReturnType<typeof rig>) => ((r.sender as any).sent as any[]).map(m => m.to);

test('a queued campaign reaches everyone who still agrees, in batches, then closes as sent', async () => {
  const r = rig(); r.add(['a@x.test', 'b@x.test', 'c@x.test']); const res = await dispatchCampaign(r.deps, S, 'c1');
  assert.deepEqual({ sent: res.sent, skipped: res.skipped, state: res.state }, { sent: 3, skipped: 0, state: 'finished' }); assert.equal(r.store.campaigns.get('c1')!.status, 'sent'); assert.deepEqual(sentTo(r), ['a@x.test', 'b@x.test', 'c@x.test']);
  const m = ((r.sender as any).sent as any[])[0]; assert.equal(m.template, 'campaign'); assert.match(m.headers['List-Unsubscribe'], /unsubscribe/); assert.equal(m.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click'); assert.equal(m.data.unsubscribeUrl, 'https://w.test/unsubscribe?s=store_1&e=a%40x.test'); assert.equal(m.idempotencyKey, campaignKey(S, 'c1', 'a@x.test'));
  assert.equal((await dispatchCampaign(r.deps, S, 'c1')).state, 'not_ready', 'a sent campaign is never sent again');
});
test('consent is checked again per person: someone who withdrew after queueing is left out, and so is anyone suppressed', async () => {
  const r = rig(); r.add(['a@x.test', 'gone@x.test', 'bounced@x.test'], ['a@x.test', 'bounced@x.test']); r.suppression.set.add(`${S}:bounced@x.test`);
  const res = await dispatchCampaign(r.deps, S, 'c1'); assert.deepEqual(sentTo(r), ['a@x.test']); assert.equal(res.skipped, 2);
  const why = Object.fromEntries(r.store.recipients.get('c1')!.map(x => [x.email, x.reason ?? x.status])); assert.deepEqual(why, { 'a@x.test': 'sent', 'gone@x.test': 'no_consent', 'bounced@x.test': 'suppressed' });
});
test('a temporary failure pauses the campaign and the next pass carries on without repeating anyone', async () => {
  const r = rig(); r.add(['a@x.test', 'b@x.test', 'c@x.test']); let calls = 0; const real = r.sender.send.bind(r.sender);
  r.deps.sender = { send: async (req: any) => { if (++calls === 2) throw new TransientError('rate limited'); return real(req); } } as any;
  const first = await dispatchCampaign(r.deps, S, 'c1'); assert.equal(first.state, 'paused'); assert.equal(first.sent, 1); assert.equal(r.store.campaigns.get('c1')!.status, 'sending');
  r.deps.sender = r.sender; const second = await dispatchCampaign(r.deps, S, 'c1'); assert.equal(second.state, 'finished'); assert.deepEqual(sentTo(r), ['a@x.test', 'b@x.test', 'c@x.test'], 'each person once');
});
test('a permanent failure marks that person failed and carries on with the rest', async () => {
  const r = rig(); r.add(['a@x.test', 'bad@x.test', 'c@x.test']); const real = r.sender.send.bind(r.sender); r.deps.sender = { send: async (req: any) => { if (req.to === 'bad@x.test') throw new PermanentError('invalid address'); return real(req); } } as any;
  const res = await dispatchCampaign(r.deps, S, 'c1'); assert.deepEqual({ sent: res.sent, failed: res.failed, state: res.state }, { sent: 2, failed: 1, state: 'finished' }); assert.equal(r.store.recipients.get('c1')!.find(x => x.email === 'bad@x.test')!.status, 'failed');
});
test('cancelling stops it between two emails; the monthly allowance is respected; quiet hours wait', async () => {
  const c = rig(); c.add(['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test']); const real = c.sender.send.bind(c.sender); c.deps.sender = { send: async (req: any) => { const out = await real(req); if (req.to === 'a@x.test') c.store.campaigns.get('c1')!.status = 'cancelled'; return out; } } as any;
  assert.equal((await dispatchCampaign(c.deps, S, 'c1')).state, 'cancelled'); assert.deepEqual(sentTo(c), ['a@x.test'], 'nothing goes out after the cancel');
  const l = rig({ limit: 2 }); l.add(['a@x.test', 'b@x.test', 'c@x.test']); const lr = await dispatchCampaign(l.deps, S, 'c1'); assert.deepEqual({ sent: lr.sent, skipped: lr.skipped }, { sent: 2, skipped: 1 }); assert.equal(l.store.recipients.get('c1')!.find(x => x.email === 'c@x.test')!.reason, 'limit_reached');
  const q = rig({ quiet: { tz: 'Europe/London', from: 21, to: 8 }, at: '2026-11-27T23:30:00Z' }); q.add(['a@x.test']); assert.equal((await dispatchCampaign(q.deps, S, 'c1')).state, 'paused'); assert.deepEqual(sentTo(q), [], 'not sent overnight'); q.clock.t = new Date('2026-11-28T10:00:00Z'); assert.equal((await dispatchCampaign(q.deps, S, 'c1')).state, 'finished', 'it goes out when the quiet hours end'); assert.deepEqual(sentTo(q), ['a@x.test']);
});
test('one pass over many campaigns; one store\'s trouble does not stop another', async () => {
  const r = rig(); r.add(['a@x.test']); r.store.add('store_2', { id: 'c2', name: 'N', subject: 'S2', preheader: '', body: 'B', ctaLabel: '', ctaUrl: '' }, [{ email: 'z@y.test', name: 'z' }]); r.consent.yes.add('store_2:z@y.test');
  const real = r.deps.store.load.bind(r.deps.store); r.deps.store.load = async (s: string, id: string) => { if (id === 'c1') throw new Error('database blip'); return real(s, id); };
  const out = await dispatchWaiting(r.deps); assert.deepEqual(out.map(o => [o.campaign, o.result.state]), [['c2', 'finished']]); assert.deepEqual(sentTo(r), ['z@y.test']);
});
