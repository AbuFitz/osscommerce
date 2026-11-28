import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelTag, scopeEmail, unscopeEmail, hasChannelTag, foreignTags, stripAllTags, looksScoped, assertDistinctTags, normalise } from './scope.ts';

test('the same address is a different identity at every merchant, and it round-trips', () => {
  const a = scopeEmail('Pat@Example.com ', 'store-a'), b = scopeEmail('pat@example.com', 'store-b');
  assert.notEqual(a, b); assert.match(a, /^pat\+o[0-9a-f]{16}@example\.com$/);
  assert.equal(unscopeEmail(a, 'store-a'), 'pat@example.com'); assert.equal(unscopeEmail(a, 'store-b'), a, 'another merchant\'s tag is not removed by this merchant\'s scope');
});
test('a shopper cannot aim at another merchant\'s account by typing its tag', () => {
  const victimAtB = scopeEmail('victim@x.com', 'store-b');
  const typed = victimAtB.replace('@x.com', '') + '@x.com';                       // the shopper types the full tagged identity while on store A
  assert.notEqual(scopeEmail(typed, 'store-a'), victimAtB); assert.ok(hasChannelTag(scopeEmail(typed, 'store-a'), 'store-a')); assert.ok(!hasChannelTag(scopeEmail(typed, 'store-a'), 'store-b'));
  assert.equal(unscopeEmail(scopeEmail(typed, 'store-a'), 'store-a'), typed, 'and their own odd-looking address still comes back exactly');
});
test('hasChannelTag is exact: right merchant, tag directly before the @', () => {
  const id = scopeEmail('a@b.com', 'm1'); assert.ok(hasChannelTag(id, 'm1')); assert.ok(!hasChannelTag(id, 'm2')); assert.ok(!hasChannelTag('a@b.com', 'm1')); assert.ok(!hasChannelTag(`${channelTag('m1')}x@b.com`, 'm1')); assert.ok(!hasChannelTag(undefined, 'm1'));
});
test('foreign tags are detected so a response can fail closed', () => {
  const s = `x ${scopeEmail('a@b.com', 'm1')} y ${scopeEmail('c@d.com', 'm2')}`; assert.equal(foreignTags(s, 'm1').length, 1); assert.equal(stripAllTags(s), 'x a@b.com y c@d.com'); assert.ok(looksScoped(s));
});
test('non-addresses are left alone for the core validators', () => { for (const s of ['', 'nobody', '@x.com', 'a@']) assert.equal(scopeEmail(s, 'm'), normalise(s)); });
test('tags are distinct across a large run of merchant codes', () => { assert.doesNotThrow(() => assertDistinctTags(Array.from({ length: 50000 }, (_, i) => `store-${i}`))); });
