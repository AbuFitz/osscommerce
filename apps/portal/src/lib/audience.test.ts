import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audienceRecipients, previewAudience } from './audience';
import { BUILTIN_AUDIENCES, EVERYONE } from '@oss-commerce/contracts';
import type { Customer } from './gateway';

const now = new Date('2026-11-27T12:00:00Z'); const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
const c = (id: string, o: Partial<Customer>): Customer => ({ id, name: id, email: `${id}@x.test`, orders: 1, spentMinor: 1000, lastOrder: ago(5), marketing: true, ...o });
test('a campaign only ever reaches people who agreed, however the audience is drawn', () => {
  const cs = [c('yes-new', {}), c('no-new', { marketing: false }), c('yes-old', { orders: 3, lastOrder: ago(90) }), c('no-email', { email: '' })];
  assert.deepEqual(audienceRecipients(cs, EVERYONE, now).map(r => r.email), ['yes-new@x.test', 'yes-old@x.test']);
  const lapsed = BUILTIN_AUDIENCES.find(a => a.key === 'lapsed')!.audience; assert.deepEqual(audienceRecipients(cs, lapsed, now).map(r => r.email), ['yes-old@x.test']);
  assert.deepEqual(previewAudience(cs, EVERYONE, now), { reach: 2, inSegment: 4, withoutConsent: 2 });
  assert.deepEqual(previewAudience(cs, BUILTIN_AUDIENCES.find(a => a.key === 'new')!.audience, now), { reach: 1, inSegment: 3, withoutConsent: 2 }, 'of the three new customers, one agreed and has an email');
});
