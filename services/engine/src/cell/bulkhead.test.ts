import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bulkhead } from './bulkhead.ts';
import { parseEnv } from './env.ts';

test('a merchant\'s concurrency allowance is its own: filling it throttles that merchant only', () => {
  let t = 0; const b = new Bulkhead({ maxConcurrent: 2, ratePerSecond: 1000 }, () => t);
  const a1 = b.admit('A'), a2 = b.admit('A'), a3 = b.admit('A'); assert.ok(a1.ok && a2.ok); assert.deepEqual(a3, { ok: false, reason: 'concurrency' });
  assert.ok(b.admit('B').ok, 'B is served while A is full'); if (a1.ok) a1.release(200, 10); assert.ok(b.admit('A').ok, 'and A recovers as soon as one request finishes');
});
test('the rate allowance is a token bucket per merchant: a burst up to the rate, then refilled over time', () => {
  let t = 0; const b = new Bulkhead({ maxConcurrent: 100, ratePerSecond: 4 }, () => t); const results = Array.from({ length: 6 }, () => b.admit('A')); assert.deepEqual(results.map(r => r.ok), [true, true, true, true, false, false]);
  for (const r of results) if (r.ok) r.release(200, 1); t += 500; assert.equal([b.admit('A'), b.admit('A'), b.admit('A')].filter(r => r.ok).length, 2, 'half a second refills half the bucket'); assert.ok(b.admit('B').ok);
});
test('usage is counted per merchant and reset on read; latency and error rate cover the window', () => {
  let t = 0; const b = new Bulkhead({ maxConcurrent: 5, ratePerSecond: 100 }, () => t); const x = b.admit('A'); const y = b.admit('A'); const z = b.admit('B'); t += 10_000;
  if (x.ok) x.release(200, 40); if (y.ok) y.release(500, 60); if (z.ok) z.release(200, 5);
  const d = b.drain(); assert.deepEqual(d.merchants.A, { requests: 2, busyMs: 100, errors: 1, throttled: 0 }); assert.equal(d.merchants.B.requests, 1); assert.equal(d.windowSeconds, 10); assert.ok(d.errorRate > 0.3 && d.errorRate < 0.4); assert.ok(d.p95Ms >= 40);
  assert.deepEqual(b.drain().merchants, {}, 'the window was reset');
});
test('limits must be positive, and a shared cell in staging or production will not start without them', () => {
  assert.throws(() => new Bulkhead({ maxConcurrent: 0, ratePerSecond: 5 })); assert.throws(() => new Bulkhead({ maxConcurrent: 5, ratePerSecond: 0 }));
  const base = { APP_ENV: 'staging', STORE_ID: 'store_demo', CELL_ID: 'cell_demo', CHANNEL_TOKEN: 'x'.repeat(20), DATABASE_URL: 'postgres://u@h/db', SUPERADMIN_USER: 'ops', SUPERADMIN_PASSWORD: 'long-random-pass-1', COOKIE_SECRET: 'c'.repeat(40), STRIPE_SECRET_KEY: 'sk_test_aaaaaaaa', STRIPE_WEBHOOK_SECRET: 'whsec_aaaaaaaa', CELL_KIND: 'shared' };
  assert.throws(() => parseEnv(base), /MERCHANT_MAX_CONCURRENT/); assert.doesNotThrow(() => parseEnv({ ...base, MERCHANT_MAX_CONCURRENT: '8', MERCHANT_RATE_PER_SECOND: '20', CELL_ID_RANGE_INDEX: '1', CELL_ID_RANGE_SIZE: '1000000' })); assert.doesNotThrow(() => parseEnv({ ...base, APP_ENV: 'development' }));
  assert.throws(() => parseEnv({ ...base, MERCHANT_MAX_CONCURRENT: '8', MERCHANT_RATE_PER_SECOND: '20', CELL_ID_RANGE_INDEX: '1', CELL_ID_RANGE_SIZE: '1000', IDENTITY_SCOPING: 'off' }), /IDENTITY_SCOPING/); assert.throws(() => parseEnv({ ...base, MERCHANT_MAX_CONCURRENT: '8', MERCHANT_RATE_PER_SECOND: '20' }), /CELL_ID_RANGE/); assert.throws(() => parseEnv({ ...base, APP_ENV: 'development', CELL_ID_RANGE_INDEX: '1' }), /both/);
});
