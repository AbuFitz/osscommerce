import { z } from 'zod';

/**
 * Commercial configuration as data. Pages, the portal and the billing integration read this; nothing hardcodes a price.
 */
export const FeatureKey = z.enum([
  'advanced_reporting', 'automation_basic', 'automation_advanced', 'priority_support', 'staff_seats', 'inventory_locations', 'custom_checkout_branding',
]);
export type FeatureKey = z.infer<typeof FeatureKey>;

export const Entitlements = z.object({
  features: z.array(FeatureKey),
  limits: z.object({
    staffSeats: z.number().int().positive(),
    stockLocations: z.number().int().positive(),
    automationRunsPerMonth: z.number().int().nonnegative(),
    emailsPerMonth: z.number().int().nonnegative(),
    storageGb: z.number().positive(),
  }),
});
export type Entitlements = z.infer<typeof Entitlements>;

export const Plan = z.object({
  id: z.string(), name: z.string(), monthlyMinor: z.number().int().nonnegative(), buildMinor: z.number().int().nonnegative(),
  entitlements: Entitlements, status: z.enum(['provisional', 'active', 'retired']),
});
export type Plan = z.infer<typeof Plan>;

export const Promotion = z.object({ id: z.string(), kind: z.enum(['percent_off_monthly', 'months_free']), value: z.number(), validFrom: z.string(), validTo: z.string() });
/** One merchant's actual terms: a plan plus any custom overrides and promotions, with effective dates for upgrades and downgrades. */
export const MerchantAgreement = z.object({
  storeId: z.string(), planId: z.string(), effectiveFrom: z.string(),
  /** A merchant's own terms where exceptional usage or a bespoke requirement has been quoted separately. A standard merchant has none. */
  overrides: z.object({ monthlyMinor: z.number().int().optional(), entitlements: Entitlements.partial().optional() }).default({}),
  promotions: z.array(Promotion).default([]),
});
export type MerchantAgreement = z.infer<typeof MerchantAgreement>;

/**
 * One standard plan (owner decision, 28 Nov 2026): £479 once for the website build, then £39 a month. No platform transaction fee on payments.
 * Standard payment-processor charges (Stripe) are paid by the merchant to the processor. Exceptional infrastructure use and bespoke enterprise requirements are quoted
 * separately and recorded as `overrides` on that merchant's agreement; nothing about them is a public plan.
 */
export const SEED_PLANS: Plan[] = [
  { id: 'commerce', name: 'OneSimpleCommerce', monthlyMinor: 3900, buildMinor: 47900, status: 'active',
    entitlements: { features: ['automation_basic'], limits: { staffSeats: 3, stockLocations: 1, automationRunsPerMonth: 1000, emailsPerMonth: 5000, storageGb: 10 } } },
];
/**
 * What may be stated publicly.
 * - platformFee: none. OneSimpleSite charges no transaction fee; only the payment processor's own charges apply.
 * - vat: OneSimpleSite Ltd is not VAT registered, so £479 and £39 are the full prices and no VAT is added.
 * - buildScope, supportAllowance: still defined per order form.
 * Processor rates have their own flag (PROCESSOR_RATES_CONFIRMED in fees.ts): Stripe has not yet confirmed the arrangement in writing.
 */
export const COMMERCIAL_CONFIRMED = { monthly: true, build: true, noPlatformFee: true, vat: true, vatRegistered: false, buildScope: false, supportAllowance: false } as const;
export const LAUNCH_PLAN = SEED_PLANS[0];

/** Resolve what a merchant actually pays and may use at a moment in time. A quoted override beats the plan; promotions come last. */
export function resolveAgreement(plan: Plan, a: MerchantAgreement, at: Date) {
  const live = a.promotions.filter(p => new Date(p.validFrom) <= at && at <= new Date(p.validTo));
  let monthly = a.overrides.monthlyMinor ?? plan.monthlyMinor;
  const pct = live.find(p => p.kind === 'percent_off_monthly')?.value; if (pct) monthly = Math.round(monthly * (1 - pct / 100));
  if (live.some(p => p.kind === 'months_free')) monthly = 0;
  const e = a.overrides.entitlements; const base = plan.entitlements;
  const entitlements: Entitlements = { features: e?.features ?? base.features, limits: { ...base.limits, ...(e?.limits ?? {}) } };
  return { monthlyMinor: monthly, entitlements };
}
export const hasFeature = (e: Entitlements, f: FeatureKey) => e.features.includes(f);
