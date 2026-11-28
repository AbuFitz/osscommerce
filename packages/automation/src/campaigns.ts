import { createHash } from 'node:crypto';
import { PermanentError } from './model.ts';
import { deferOutOfQuietHours } from './policy.ts';
import type { Clock, ConsentPort, LimitsPort, Sender, SuppressionPort } from './ports.ts';

/**
 * Sends a queued campaign to its chosen recipients, one at a time, checking each person again at the moment of sending.
 * Safe to run over and over, and across restarts: a recipient is only ever marked once, the provider de-duplicates on the idempotency key,
 * and a campaign that is cancelled stops between two emails.
 */
export interface CampaignJob { id: string; name: string; subject: string; preheader: string; body: string; ctaLabel: string; ctaUrl: string; status: 'queued' | 'sending' | 'sent' | 'cancelled' | 'draft' }
export interface CampaignRecipient { email: string; name: string }
export interface CampaignStore {
  waiting(): Promise<{ storeId: string; id: string }[]>;
  load(storeId: string, id: string): Promise<CampaignJob | null>;
  /** queued becomes sending. False if someone else got there first or it was cancelled. A campaign already sending is also claimable, so a crashed run resumes. */
  claim(storeId: string, id: string): Promise<boolean>;
  pending(storeId: string, id: string, limit: number): Promise<CampaignRecipient[]>;
  mark(storeId: string, id: string, email: string, status: 'sent' | 'skipped' | 'failed', reason?: string): Promise<void>;
  /** Counts the outcomes and closes the campaign as sent when nothing is pending. */
  finish(storeId: string, id: string): Promise<{ done: boolean }>;
  /** Marketing emails (campaigns and automations) already sent this month, for the store's allowance. */
  sentThisMonth(storeId: string): Promise<number>;
}
export interface CampaignDeps { store: CampaignStore; consent: ConsentPort; suppression: SuppressionPort; limits: LimitsPort; sender: Sender; clock: Clock; unsubscribeUrl: (storeId: string, email: string) => string; batch?: number }
export type DispatchResult = { sent: number; skipped: number; failed: number; state: 'finished' | 'more' | 'paused' | 'cancelled' | 'not_ready' };

export const campaignKey = (storeId: string, campaignId: string, email: string) => createHash('sha256').update([storeId, campaignId, email.toLowerCase()].join('\u0000')).digest('hex').slice(0, 40);

export async function dispatchCampaign(d: CampaignDeps, storeId: string, id: string): Promise<DispatchResult> {
  const out: DispatchResult = { sent: 0, skipped: 0, failed: 0, state: 'not_ready' };
  const c = await d.store.load(storeId, id); if (!c || (c.status !== 'queued' && c.status !== 'sending')) return out;
  // Marketing is not sent overnight in the merchant's time zone; it waits for the next pass.
  const quiet = await d.limits.quietHours(storeId); const now = d.clock.now(); if (quiet && deferOutOfQuietHours(now, quiet).getTime() > now.getTime()) return { ...out, state: 'paused' };
  if (!(await d.store.claim(storeId, id))) return out;
  const limit = await d.limits.automationRunsPerMonth(storeId); let used = await d.store.sentThisMonth(storeId);
  for (;;) {
    const batch = await d.store.pending(storeId, id, d.batch ?? 50); if (!batch.length) break;
    for (const r of batch) {
      if ((await d.store.load(storeId, id))?.status === 'cancelled') return { ...out, state: 'cancelled' };
      const skip = async (reason: string) => { await d.store.mark(storeId, id, r.email, 'skipped', reason); out.skipped++; };
      if (!(await d.consent.hasMarketingConsent(storeId, r.email))) { await skip('no_consent'); continue; }       // withdrawn since it was queued
      if (await d.suppression.isSuppressed(storeId, r.email)) { await skip('suppressed'); continue; }
      if (used >= limit) { await skip('limit_reached'); continue; }
      try {
        await d.sender.send({ storeId, template: 'campaign', to: r.email, audience: 'shopper', idempotencyKey: campaignKey(storeId, id, r.email),
          data: { campaignId: id, subject: c.subject, preheader: c.preheader, body: c.body, ctaLabel: c.ctaLabel, ctaUrl: c.ctaUrl, unsubscribeUrl: d.unsubscribeUrl(storeId, r.email) },
          headers: { 'List-Unsubscribe': `<${d.unsubscribeUrl(storeId, r.email)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
        await d.store.mark(storeId, id, r.email, 'sent'); out.sent++; used++;
      } catch (e) {
        if (e instanceof PermanentError) { await d.store.mark(storeId, id, r.email, 'failed', e.message.slice(0, 200)); out.failed++; continue; }
        // A temporary problem (rate limit, provider outage): stop here, leave this and everyone after them pending, and pick up on the next pass.
        return { ...out, state: 'paused' };
      }
    }
  }
  const f = await d.store.finish(storeId, id); return { ...out, state: f.done ? 'finished' : 'more' };
}
/** One pass over everything waiting. One store's trouble never stops another's campaign. */
export async function dispatchWaiting(d: CampaignDeps): Promise<{ campaign: string; result: DispatchResult }[]> {
  const results: { campaign: string; result: DispatchResult }[] = [];
  for (const w of await d.store.waiting()) { try { results.push({ campaign: w.id, result: await dispatchCampaign(d, w.storeId, w.id) }); } catch { /* try again next pass */ } }
  return results;
}
