import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCampaign as v, BUILTIN_AUDIENCES, EVERYONE, safeCtaUrl, type CampaignContent } from './campaigns.ts';
import { inSegment, validateSegment } from './segments.ts';

const ok: CampaignContent = { name: 'Autumn', subject: 'New mugs are here', preheader: '', body: 'Hello,\n\nWe have new mugs.', ctaLabel: '', ctaUrl: '', audience: EVERYONE };
test('a good campaign passes; each mistake is explained', () => {
  assert.equal(v(ok), null); assert.equal(v({ ...ok, ctaLabel: 'Shop now', ctaUrl: 'https://shop.example/new' }), null);
  for (const [o, re] of [[{ name: ' ' }, /name/], [{ subject: '' }, /subject/], [{ subject: 'a\nb' }, /one line/], [{ body: '  ' }, /message/], [{ body: 'x'.repeat(8001) }, /8,000/], [{ preheader: 'x'.repeat(201) }, /preview/], [{ ctaLabel: 'Shop' }, /both/], [{ ctaUrl: 'https://x.test' }, /both/], [{ ctaLabel: 'Shop', ctaUrl: 'http://x.test' }, /https/], [{ ctaLabel: 'Shop', ctaUrl: 'javascript:alert(1)' }, /https/], [{ audience: { label: '' } }, /who/], [{ audience: { label: 'x', definition: { match: 'all', rules: [] } } }, /at least one/]] as const) assert.match(v({ ...ok, ...(o as object) })!, re as RegExp);
});
test('the button link is secure web only, with no credentials in it', () => { assert.equal(safeCtaUrl('https://a.test/p?x=1'), true); for (const b of ['http://a.test', '//a.test', 'https://user:pw@a.test', 'ftp://a.test', 'not a url', '']) assert.equal(safeCtaUrl(b), false, b); });
test('built-in audiences are valid rules and pick the right people', () => {
  const now = new Date('2026-11-27T12:00:00Z'); const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString(); const by = (k: string) => BUILTIN_AUDIENCES.find(a => a.key === k)!.audience;
  for (const a of BUILTIN_AUDIENCES) if (a.audience.definition) assert.equal(validateSegment('x', a.audience.definition), null, a.key);
  const fresh = { orders: 1, spentMinor: 2000, lastOrder: ago(5), marketing: true }, repeat = { orders: 3, spentMinor: 9000, lastOrder: ago(20), marketing: true }, gone = { orders: 2, spentMinor: 4000, lastOrder: ago(90), marketing: true };
  assert.deepEqual([fresh, repeat, gone].map(c => inSegment(c, by('new').definition!, now)), [true, false, false]); assert.deepEqual([fresh, repeat, gone].map(c => inSegment(c, by('returning').definition!, now)), [false, true, true]); assert.deepEqual([fresh, repeat, gone].map(c => inSegment(c, by('lapsed').definition!, now)), [false, false, true]); assert.equal(by('all').definition, undefined);
});
