import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { HttpCellControl, collectCell, checkHealth, MemRegistry, FakeControl, signBody, type CellMetricsReport } from './index.ts';
import { cell } from './fixtures.ts';

const SECRET = 'c'.repeat(43);
const verify = (secret: string, body: string, header: string) => { const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? ''); if (!m) return false; return createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex') === m[2]; };
async function fakeCell(report?: CellMetricsReport) {
  const seen: { path: string; body: any }[] = []; let ready = true;
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', d => raw += d); req.on('end', () => {
    if (req.url === '/health') return void res.end(JSON.stringify({ ok: true, version: 'v9' })); if (req.url === '/ready') { res.statusCode = ready ? 200 : 503; return void res.end('{}'); }
    if (!verify(SECRET, raw, String(req.headers['oss-signature']))) { res.statusCode = 401; return void res.end('{}'); } seen.push({ path: req.url!, body: JSON.parse(raw || '{}') });
    if (req.url === '/control/metrics') return void res.end(JSON.stringify(report)); res.statusCode = req.url === '/control/reindex' ? 202 : 200; res.end('{"ok":true}'); }); });
  await new Promise<void>(r => srv.listen(0, r)); const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  return { url, seen, setReady: (v: boolean) => { ready = v; }, close: () => srv.close() };
}

test('the control client signs every call the way the cell verifies it, and reports readiness and version from /health and /ready', async () => {
  const f = await fakeCell(); const c = { ...cell('x'), url: f.url }; const ctl = new HttpCellControl({ secretFor: () => SECRET });
  try {
    assert.deepEqual(await ctl.probe(c), { ready: true, detail: undefined, version: 'v9' }); f.setReady(false); assert.equal((await ctl.probe(c)).ready, false); f.setReady(true);
    await ctl.registerMerchant(c, { storeId: 's1', channelCode: 'store-1', account: 'acct_1', publishableKey: 'pk' }); await ctl.setGate(c, 's1', false, 'x', 'migration', 5); await ctl.reindex(c, 's1');
    assert.deepEqual(f.seen.map(s => s.path), ['/control/merchant', '/control/checkout', '/control/reindex']); assert.deepEqual(f.seen[1].body, { storeId: 's1', allowed: false, reason: 'x', sequence: 5, source: 'migration' });
    await assert.rejects(new HttpCellControl({ secretFor: () => 'wrong'.repeat(10) }).setGate(c, 's1', true, undefined, 'merchant', 1), /refused the gate change \(401\)/);
    assert.equal(signBody('a', '{}', 100), `t=100,v1=${createHmac('sha256', 'a').update('100.{}').digest('hex')}`);
  } finally { f.close(); }
});

const report: CellMetricsReport = { at: new Date().toISOString(), process: { cpuSeconds: 3, wallSeconds: 10, memoryBytes: 5e8 }, db: { connections: 7, sizeBytes: 1e9 }, queue: { pending: 4 }, latencyP95Ms: 120, errorRate: 0.01, windowSeconds: 10, merchants: [{ storeId: 's1', requests: 100, busyMs: 4000, errors: 1, throttled: 2 }, { storeId: 'not-mine', requests: 5, busyMs: 1, errors: 0, throttled: 0 }] };
test('collection turns a cell\'s report into measurements and per-merchant usage, drops merchants the cell should not hold, and records failures', async () => {
  const reg = new MemRegistry(), control = new FakeControl(); await reg.saveCell(cell('A')); await reg.assignStore('s1', 'A'); control.metricsByCell.set('A', report);
  assert.deepEqual(await collectCell({ reg, control }, (await reg.getCell('A'))!), { ok: true }); const s = reg.sampleList.A[0]; assert.equal(s.cpu, 0.3); assert.equal(s.memory, 5e8); assert.equal(s.db_connections, 7); assert.equal(s.queue_depth, 4); assert.equal(s.activeMerchants, 1);
  assert.deepEqual(reg.usageList.A[0].map(u => [u.storeId, u.requests, u.dbMs, u.throttled]), [['s1', 100, 4000, 2]], 'only merchants that live on this cell are recorded');
  control.failAt.add('metrics:A'); const bad = await collectCell({ reg, control }, (await reg.getCell('A'))!); assert.equal(bad.ok, false); assert.deepEqual(reg.health['A/metrics'], [true, false]);
});
test('health has hysteresis: one failed probe changes nothing, N in a row takes only that cell out, and it must recover for M probes before it is trusted again', async () => {
  const reg = new MemRegistry(), control = new FakeControl(); await reg.saveCell(cell('A')); await reg.saveCell(cell('B')); const p = { failuresToDown: 3, successesToUp: 2 }; const get = async (id: string) => (await reg.getCell(id))!;
  control.notReady.add('A'); await checkHealth({ reg, control }, await get('A'), p); await checkHealth({ reg, control }, await get('A'), p); assert.equal((await get('A')).healthy, true, 'two failures are not enough');
  await checkHealth({ reg, control }, await get('A'), p); assert.equal((await get('A')).healthy, false, 'three in a row'); assert.equal((await get('B')).healthy, true, 'another cell is unaffected');
  control.notReady.delete('A'); await checkHealth({ reg, control }, await get('A'), p); assert.equal((await get('A')).healthy, false, 'one good probe is not trust'); await checkHealth({ reg, control }, await get('A'), p); assert.equal((await get('A')).healthy, true, 'two good probes restore it');
});
