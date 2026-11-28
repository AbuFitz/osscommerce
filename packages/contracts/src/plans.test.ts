import test from 'node:test';
import assert from 'node:assert/strict';
import { SEED_PLANS, LAUNCH_PLAN, COMMERCIAL_CONFIRMED, resolveAgreement, hasFeature, MerchantAgreement } from './plans.ts';

const [commerce] = SEED_PLANS;
const agr = (o: Partial<MerchantAgreement> = {}): MerchantAgreement => ({ storeId: 's', planId: 'commerce', effectiveFrom: '2026-01-01', overrides: {}, promotions: [], ...o });
const T = new Date('2026-06-01');

test('one standard plan: £39 a month, £479 once, and no platform transaction fee anywhere in it', () => {
  assert.equal(SEED_PLANS.length, 1); assert.equal(LAUNCH_PLAN, commerce); assert.deepEqual([commerce.monthlyMinor, commerce.buildMinor, commerce.status], [3900, 47900, 'active']);
  assert.ok(!('fee' in commerce) && !('buildFromMinor' in commerce), 'no fee schedule, no tiers, no "from" price'); assert.equal(COMMERCIAL_CONFIRMED.noPlatformFee, true);
  const r = resolveAgreement(commerce, agr(), T); assert.equal(r.monthlyMinor, 3900); assert.ok(!('feeBp' in r));
});
test('a quoted override beats the plan (exceptional usage or a bespoke requirement), and nothing else about the plan changes', () => { assert.equal(resolveAgreement(commerce, agr({ overrides: { monthlyMinor: 9900 } }), T).monthlyMinor, 9900); assert.equal(resolveAgreement(commerce, agr(), T).monthlyMinor, 3900); });
test('promotions: percent off and free months, only inside their dates', () => {
  const pct = { id: 'p', kind: 'percent_off_monthly' as const, value: 50, validFrom: '2026-05-01', validTo: '2026-07-01' };
  assert.equal(resolveAgreement(commerce, agr({ promotions: [pct] }), T).monthlyMinor, 1950); assert.equal(resolveAgreement(commerce, agr({ promotions: [{ ...pct, validTo: '2026-05-15' }] }), T).monthlyMinor, 3900, 'expired');
  assert.equal(resolveAgreement(commerce, agr({ promotions: [{ id: 'f', kind: 'months_free', value: 1, validFrom: '2026-05-01', validTo: '2026-07-01' }] }), T).monthlyMinor, 0);
});
test('entitlements: the standard plan has basic automation only; an override can grant more', () => {
  assert.ok(hasFeature(resolveAgreement(commerce, agr(), T).entitlements, 'automation_basic')); assert.ok(!hasFeature(resolveAgreement(commerce, agr(), T).entitlements, 'advanced_reporting'));
  assert.ok(hasFeature(resolveAgreement(commerce, agr({ overrides: { entitlements: { features: ['advanced_reporting'] } } }), T).entitlements, 'advanced_reporting'));
});
test('the old fee fields are refused if anyone tries to bring them back', () => { assert.throws(() => MerchantAgreement.parse({ ...agr(), promotions: [{ id: 'x', kind: 'fee_bp_override', value: 0, validFrom: 'a', validTo: 'b' }] })); });

import { validateDraft, combinations } from './catalogue.ts';
test('catalogue rules live in contracts: variants must pick one value per group, with unique combinations', () => {
  const d = { title: 'Tee', optionGroups: [{ name: 'Size', options: ['S', 'M'] }], variants: [{ options: ['S'], sku: 'A', priceMinor: 1, stock: 1 }, { options: ['S'], sku: 'B', priceMinor: 1, stock: 1 }] };
  assert.match(validateDraft(d).join(' '), /already exists/); assert.equal(combinations([{ name: 'a', options: ['1', '2'] }, { name: 'b', options: ['x'] }]).length, 2);
});
