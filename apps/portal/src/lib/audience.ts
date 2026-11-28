import { inSegment, type CampaignAudience } from '@oss-commerce/contracts';
import type { AudiencePreview, Customer } from './gateway';

/** Who a campaign reaches: customers in the chosen segment who have agreed to marketing email. Agreement is rechecked per person when the email is sent. */
export function audienceRecipients(customers: Customer[], a: CampaignAudience, now: Date): { email: string; name: string }[] {
  return customers.filter(c => c.marketing && c.email && (!a.definition || inSegment(c, a.definition, now))).map(c => ({ email: c.email, name: c.name }));
}
export function previewAudience(customers: Customer[], a: CampaignAudience, now: Date): AudiencePreview {
  const inSeg = customers.filter(c => !a.definition || inSegment(c, a.definition, now)); const reach = inSeg.filter(c => c.marketing && c.email).length;
  return { reach, inSegment: inSeg.length, withoutConsent: inSeg.length - reach };
}
