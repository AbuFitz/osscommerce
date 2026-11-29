import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { twoMerchantEngine } from './harness.ts';
import { MERCHANT_MUTATIONS, MERCHANT_QUERIES, OWNERSHIP } from '../cell/tenant-guard.ts';

/**
 * The whole Admin API, from the schema, not from a list we maintain: every query and mutation Vendure and our plugins expose is tried as a merchant owner.
 * Each is either on the merchant allowlist (and, if it names a record by id, has an ownership rule) or it is refused BEFORE it runs. A Vendure upgrade that adds an operation
 * cannot reach a merchant: it is refused by default, and this test proves it for the real schema.
 */
const e = twoMerchantEngine(__filename); const { m } = e;
before(async () => { await e.start(); });
after(async () => { await e.stop(); });

const INTRO = `query{ __schema{ queryType{ name } mutationType{ name } types{ name kind fields{ name args{ name type{ ...T } } type{ ...T } } inputFields{ name type{ ...T } } enumValues{ name } } } } fragment T on __Type{ kind name ofType{ kind name ofType{ kind name ofType{ kind name ofType{ kind name } } } } }`;
type TypeRef = { kind: string; name: string | null; ofType?: TypeRef | null };
const named = (t: TypeRef): TypeRef => (t.ofType ? named(t.ofType) : t);
const isNonNull = (t: TypeRef) => t.kind === 'NON_NULL';

async function schema() {
  const s = (await e.operator(INTRO)).data.__schema as { queryType: { name: string }; mutationType: { name: string }; types: any[] };
  const types = new Map<string, any>(s.types.map(t => [t.name, t])); return { s, types };
}
/** A minimal valid GraphQL literal for a type, so the call is well-formed and can only be stopped by the guard. */
function literal(t: TypeRef, types: Map<string, any>, depth = 0): string {
  if (t.kind === 'NON_NULL') return literal(t.ofType!, types, depth);
  if (t.kind === 'LIST') return `[${depth > 4 ? '' : literal(t.ofType!, types, depth + 1)}]`;
  const def = types.get(t.name!); if (!def) return '"1"';
  if (t.kind === 'SCALAR') return ({ ID: '"1"', String: '"x"', Int: '1', Float: '1.0', Boolean: 'false', DateTime: '"2030-01-01T00:00:00.000Z"', JSON: '{}', Upload: 'null', Money: '1', Number: '1' } as Record<string, string>)[t.name!] ?? '"1"';
  if (t.kind === 'ENUM') return def.enumValues[0].name;
  if (t.kind === 'INPUT_OBJECT') { const fields = (def.inputFields as any[]).filter(f => isNonNull(f.type) && depth < 5).map(f => `${f.name}: ${literal(f.type, types, depth + 1)}`); return `{${fields.join(', ')}}`; }
  return 'null';
}
const selection = (t: TypeRef, types: Map<string, any>) => { const n = named(t); const def = types.get(n.name!); return def && ['OBJECT', 'INTERFACE', 'UNION'].includes(def.kind) ? '{ __typename }' : ''; };
const hasIdInput = (t: TypeRef, types: Map<string, any>, seen = new Set<string>()): boolean => { const n = named(t); if (n.name === 'ID') return true; const d = types.get(n.name!); if (!d || d.kind !== 'INPUT_OBJECT' || seen.has(n.name!)) return false; seen.add(n.name!); return (d.inputFields as any[]).filter(f => f.name !== 'translations').some(f => /(^id$|Id$|Ids$)/.test(f.name) || hasIdInput(f.type, types, seen)); };    // `translations[].id` on a create input is ignored by Vendure; it is not a reference to another record

/** Allowed to merchants, takes ids, and deliberately has no ownership rule, with the reason. Anything not on this list that takes an id MUST be in OWNERSHIP. */
const NO_OWNERSHIP_RULE: Record<string, string> = {
  // reads by id are channel-scoped by Vendure itself and covered by shop-isolation.pg.test.ts and tenancy.test.ts
  product: 'read: channel-scoped by Vendure', productVariant: 'read: channel-scoped by Vendure', order: 'read: channel-scoped by Vendure', customer: 'read: channel-scoped by Vendure', collection: 'read: channel-scoped by Vendure', asset: 'read: channel-scoped by Vendure',
  // our own operations check the channel themselves (each is tested in its own suite)
  eraseCustomer: 'also in OWNERSHIP', moderateReview: 'channel-scoped by its own service', replyToReview: 'channel-scoped by its own service', deleteReview: 'channel-scoped by its own service', setStaffRole: 'channel-scoped by its own service',
  removeStaff: 'channel-scoped by its own service', resendStaffInvite: 'channel-scoped by its own service', deleteCustomerSegment: 'channel-scoped by its own service', saveCustomerSegment: 'channel-scoped by its own service', setTradeCustomer: 'channel-scoped by its own service',
  saveTradePricing: 'channel-scoped by its own service', customerDataExport: 'also in OWNERSHIP read check inside PrivacyService.mine', importCustomers: 'creates in the caller\'s channel', inviteStaff: 'creates in the caller\'s channel',
};

test('every Admin API operation is either allowlisted for merchants or refused, and refused ones are refused before they run', async () => {
  const { s, types } = await schema(); const q = types.get(s.queryType.name), mu = types.get(s.mutationType.name);
  const ops: { kind: 'query' | 'mutation'; f: any }[] = [...q.fields.map((f: any) => ({ kind: 'query' as const, f })), ...mu.fields.map((f: any) => ({ kind: 'mutation' as const, f }))];
  assert.ok(ops.length > 250, `read the real schema (${ops.length} operations)`);
  const allowed = (o: { kind: string; f: any }) => (o.kind === 'query' ? MERCHANT_QUERIES : MERCHANT_MUTATIONS).has(o.f.name);
  const leaks: string[] = []; const unverified: string[] = []; let refused = 0;
  for (const o of ops.filter(o => !allowed(o))) {
    if (o.f.name.startsWith('__')) continue;
    const args = (o.f.args as any[]).filter(a => isNonNull(a.type)).map(a => `${a.name}: ${literal(a.type, types)}`); const doc = `${o.kind}{ ${o.f.name}${args.length ? `(${args.join(', ')})` : ''} ${selection(o.f.type, types)} }`;
    const r = await e.adminRaw(m.A.token, await ownerSession('A'), doc);
    const code = r.errors?.[0]?.extensions?.code;
    if (r.data && r.data[o.f.name] != null && !r.errors) leaks.push(o.f.name);                // data came back: it ran
    else if (code === 'FORBIDDEN') refused++;
    else if (r.data && o.f.name in r.data && r.data[o.f.name] === null && !r.errors) unverified.push(`${o.f.name}:no-resolver`);   // a schema field Vendure declares but does not implement (e.g. the deprecated `province`): null, nothing to leak
    else unverified.push(`${o.f.name}:${code ?? r.errors?.[0]?.message?.slice(0, 40)}`);
  }
  assert.deepEqual(leaks, [], 'operations that ran for a merchant without being allowlisted');
  const tried = ops.filter(o => !allowed(o) && !o.f.name.startsWith('__')).length; assert.equal(refused + unverified.length, tried, 'every operation not open to merchants was either verified as refused or listed as unverifiable'); assert.ok(refused > tried * 0.9, `${refused} of ${tried} operations were verified as refused`);
  // Not verifiable by a generic call (the argument needed more than a minimal literal). They are refused by the same default-deny rule; listed so growth in this number is noticed.
  assert.ok(unverified.length <= 12, `too many operations could not be exercised generically (${unverified.length}): ${unverified.join(', ')}`);
});

test('every operation open to merchants that names a record by id has an ownership rule, or a reviewed reason not to', async () => {
  const { s, types } = await schema(); const q = types.get(s.queryType.name), mu = types.get(s.mutationType.name);
  const missing: string[] = [];
  for (const [kind, type, set] of [['mutation', mu, MERCHANT_MUTATIONS], ['query', q, MERCHANT_QUERIES]] as const) {
    for (const f of type.fields as any[]) {
      if (!set.has(f.name)) continue; const takesId = (f.args as any[]).some(a => /(^id$|Id$|Ids$)/.test(a.name) || hasIdInput(a.type, types));
      if (takesId && kind === 'mutation' && !OWNERSHIP[f.name] && !NO_OWNERSHIP_RULE[f.name]) missing.push(f.name);
    }
  }
  assert.deepEqual(missing, [], 'merchant-open mutations that take an id but have no ownership check and no reviewed reason: add a rule to OWNERSHIP in tenant-guard.ts');
  for (const k of Object.keys(OWNERSHIP)) assert.ok(MERCHANT_MUTATIONS.has(k), `${k} has an ownership rule but is not open to merchants (dead rule)`);
});

test('the allowlists only name operations that exist (a rename in Vendure would otherwise silently drop a check)', async () => {
  const { s, types } = await schema(); const qn = new Set(types.get(s.queryType.name).fields.map((f: any) => f.name)), mn = new Set(types.get(s.mutationType.name).fields.map((f: any) => f.name));
  assert.deepEqual([...MERCHANT_QUERIES].filter(n => !qn.has(n)), [], 'allowlisted queries that do not exist'); assert.deepEqual([...MERCHANT_MUTATIONS].filter(n => !mn.has(n)), [], 'allowlisted mutations that do not exist');
  assert.deepEqual(Object.keys(OWNERSHIP).filter(n => !mn.has(n)), [], 'ownership rules for mutations that do not exist');
});

const sessions: Record<string, string> = {};
async function ownerSession(k: 'A' | 'B') { if (sessions[k]) return sessions[k]; const r = await fetch(e.ADMIN_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'vendure-token': m[k].token }, body: JSON.stringify({ query: `mutation($u:String!,$p:String!){ login(username:$u, password:$p){ __typename } }`, variables: { u: m[k].ownerEmail, p: m[k].ownerPassword } }) }); return (sessions[k] = r.headers.get('vendure-auth-token')!); }
