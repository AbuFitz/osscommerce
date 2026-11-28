import { validateSegment, type SegmentDefinition } from './segments.ts';

/**
 * A marketing campaign: who it goes to and what it says. Validated here for the portal (to explain a mistake) and again by whatever stores it.
 * The audience is "customers who agreed to marketing email" narrowed by an optional segment. Agreement is checked again per person when each email is sent.
 */
export interface CampaignAudience { /** What the merchant sees, for example "Everyone who agreed" or a saved segment's name. */ label: string; definition?: SegmentDefinition }
export interface CampaignContent { name: string; subject: string; preheader: string; body: string; ctaLabel: string; ctaUrl: string; audience: CampaignAudience }
export const MAX_CAMPAIGN_RECIPIENTS = 5000;
export const EVERYONE: CampaignAudience = { label: 'Everyone who agreed to marketing email' };
/** Built-in audiences, written as rules so they behave exactly like a saved segment. */
export const BUILTIN_AUDIENCES: { key: string; audience: CampaignAudience }[] = [
  { key: 'all', audience: EVERYONE },
  { key: 'new', audience: { label: 'New customers (first order in the last 30 days)', definition: { match: 'all', rules: [{ field: 'orders', op: 'eq', value: 1 }, { field: 'daysSinceOrder', op: 'lte', value: 30 }] } } },
  { key: 'returning', audience: { label: 'Returning customers (more than one order)', definition: { match: 'all', rules: [{ field: 'orders', op: 'gte', value: 2 }] } } },
  { key: 'lapsed', audience: { label: 'Not back in 60 days', definition: { match: 'all', rules: [{ field: 'daysSinceOrder', op: 'gte', value: 60 }] } } },
];
/** A button may only lead to a secure web address. */
export const safeCtaUrl = (u: string) => { try { const x = new globalThis.URL(u); return x.protocol === 'https:' && !!x.hostname && !x.username && !x.password; } catch { return false; } };

export function validateCampaign(c: CampaignContent): string | null {
  const name = c.name.trim(); if (!name) return 'Give the campaign a name (only you see it).'; if (name.length > 80) return 'Keep the name under 80 characters.';
  const subject = c.subject.trim(); if (!subject) return 'Write a subject line.'; if (subject.length > 150) return 'Keep the subject under 150 characters.'; if (/[\r\n]/.test(c.subject)) return 'The subject must be one line.';
  if (c.preheader.length > 200) return 'Keep the preview text under 200 characters.';
  const body = c.body.trim(); if (!body) return 'Write the message.'; if (body.length > 8000) return 'Keep the message under 8,000 characters.';
  if ((c.ctaLabel.trim() === '') !== (c.ctaUrl.trim() === '')) return 'A button needs both a label and a link, or neither.';
  if (c.ctaLabel.trim().length > 40) return 'Keep the button label under 40 characters.'; if (c.ctaUrl.trim() && !safeCtaUrl(c.ctaUrl.trim())) return 'The button link must start with https://.';
  if (!c.audience?.label?.trim()) return 'Choose who it goes to.';
  if (c.audience.definition) { const bad = validateSegment('audience', c.audience.definition); if (bad) return bad; }
  return null;
}
