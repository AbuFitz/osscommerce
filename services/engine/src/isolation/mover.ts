import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { CLASSIFICATION } from './classification.ts';

/**
 * Copies ONE merchant's data from one engine database to another, from the same classification the isolation audit uses. It is the mechanism behind merchant migration between cells.
 *
 * IDs are PRESERVED, not renumbered. Vendure keeps ids inside JSON (collection filters, promotion and shipping arguments) and Stripe metadata carries order ids; renumbering would break both and every
 * link a shopper has been sent. That requires that ids never collide between cells: every cell allocates ids from its own range (see id-range.ts), and the copy REFUSES if any incoming row would collide.
 * Platform rows (tax categories, zones, regions, sellers, tags, the shared payment method and platform roles) differ per cell and are mapped by their natural key (name or code), never copied.
 * Anything the merchant's rows reference that is not the merchant's own (and is not a platform row) aborts the copy: that would be a cross-merchant reference, and copying it would create a dangling or shared row.
 * Not copied by design: sessions (shoppers sign in again), the search index (rebuilt on the target), queue state, and cell bookkeeping.
 */
type Row = Record<string, any>; type Table = { name: string; cols: { name: string; type: string; nullable: boolean }[]; pk: string[] };
type Edge = { child: string; col: string; parent: string };
export interface Schema { tables: Map<string, Table>; edges: Edge[] }
export type Collected = Map<string, Map<string, Row>>;
export interface PlatformLinks { paymentMethodIds: string[]; roleCodes: string[]; rootCollection: boolean }

const PLATFORM_KEYS: Record<string, string[]> = { channel: ['code'], tax_category: ['name'], zone: ['name'], region: ['code', 'type'], seller: ['name'], tax_rate: ['name'], tag: ['value'], customer_group: ['name'], payment_method: ['code'], role: ['code'] };
const PLATFORM_ROLES = new Set(['__super_admin_role__', '__customer_role__']); const SHARED_PAYMENT_METHOD = 'stripe-connect';
/** Rows computed from rules, not entered by anyone (a rule collection's members). They are copied only where both sides are the merchant's; the rest is recomputed on the target. Vendure stores rule matches across ALL channels, so a collection can list another merchant's variants here (reads are filtered by channel; the rows are not). */
const DERIVED = new Set(['collection_product_variants_product_variant']);
const NOT_COPIED = new Set(['session', 'search_index_item', 'oss_merchant', 'job_record', 'job_record_buffer', 'scheduled_task_record', 'oss_cell_state', 'oss_outbox', 'oss_processed_event']);
const scopeOf = (t: string) => CLASSIFICATION[t]?.scope;
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const keyOf = (t: Table, r: Row) => (t.pk.length === 1 ? String(r[t.pk[0]]) : JSON.stringify(t.pk.map(c => r[c])));

export async function readSchema(db: Client): Promise<Schema> {
  const tables = new Map<string, Table>();
  for (const r of (await db.query(`select table_name n from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).rows) tables.set(r.n, { name: r.n, cols: [], pk: [] });
  for (const r of (await db.query(`select table_name t, column_name c, data_type d, is_nullable n from information_schema.columns where table_schema = 'public' order by ordinal_position`)).rows) tables.get(r.t)?.cols.push({ name: r.c, type: r.d, nullable: r.n === 'YES' });
  for (const r of (await db.query(`select cl.relname t, a.attname c from pg_index i join pg_class cl on cl.oid = i.indrelid join pg_attribute a on a.attrelid = cl.oid and a.attnum = any(i.indkey) where i.indisprimary and cl.relnamespace = 'public'::regnamespace order by array_position(i.indkey::int[], a.attnum::int)`)).rows) tables.get(r.t)?.pk.push(r.c);
  const edges: Edge[] = (await db.query(`select cl.relname child, a.attname col, cf.relname parent from pg_constraint c join pg_class cl on cl.oid = c.conrelid join pg_class cf on cf.oid = c.confrelid join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] where c.contype = 'f' and array_length(c.conkey, 1) = 1 and cl.relnamespace = 'public'::regnamespace`)).rows;
  return { tables, edges };
}
export function assertCompatible(a: Schema, b: Schema) {
  const sig = (s: Schema) => [...s.tables.values()].map(t => `${t.name}(${t.cols.map(c => `${c.name}:${c.type}`).join(',')})`).sort().join('\n');
  if (sig(a) !== sig(b)) { const x = new Set(sig(a).split('\n')), y = new Set(sig(b).split('\n')); throw new Error(`The two cells do not have the same schema; migrate both to the same engine version first. Differences: ${[...x].filter(v => !y.has(v)).concat([...y].filter(v => !x.has(v))).slice(0, 5).join(' | ')}`); }
}

/** Everything that belongs to the merchant's channel in `db`, by the rules above. */
export async function collect(db: Client, s: Schema, channelCode: string): Promise<{ rows: Collected; channel: Row; platformLinks: PlatformLinks; rootCollections: Set<string> }> {
  const channel = (await db.query(`select * from channel where code = $1`, [channelCode])).rows[0]; if (!channel) throw new Error(`No channel with code ${channelCode}`);
  const rows: Collected = new Map(); const add = (t: string, r: Row) => { const T = s.tables.get(t)!; const m = rows.get(t) ?? rows.set(t, new Map()).get(t)!; const k = keyOf(T, r); if (m.has(k)) return false; m.set(k, r); return true; };
  const byIds = async (t: string, col: string, ids: unknown[]) => ids.length ? (await db.query(`select * from ${q(t)} where ${q(col)} = any($1::${s.tables.get(t)!.cols.find(c => c.name === col)!.type === 'character varying' ? 'text[]' : 'int[]'})`, [ids.map(String)])).rows : [];
  add('channel', channel); const platformLinks: PlatformLinks = { paymentMethodIds: [], roleCodes: [], rootCollection: false };
  // 1. what the channel owns directly: link tables and channel columns
  for (const [name, T] of s.tables) {
    if (NOT_COPIED.has(name)) continue;
    if (scopeOf(name) === 'link') { const entityCol = T.cols.find(c => c.name !== 'channelId')!.name; const entity = name.replace(/_channels_channel$/, '');
      for (const l of (await db.query(`select * from ${q(name)} where "channelId" = $1`, [channel.id])).rows) {
        const e = (await db.query(`select * from ${q(entity)} where id = $1`, [l[entityCol]])).rows[0]; if (!e) continue;
        if (entity === 'payment_method' && e.code === SHARED_PAYMENT_METHOD) { platformLinks.paymentMethodIds.push(String(e.id)); continue; }
        if (entity === 'role' && PLATFORM_ROLES.has(e.code)) { platformLinks.roleCodes.push(e.code); continue; }
        if (entity === 'collection' && e.isRoot) { platformLinks.rootCollection = true; continue; }      // every channel hangs its collections off the cell's root: the target's own root is linked to the new channel instead
        add(name, l); add(entity, e); }
    } else if (scopeOf(name) === 'channel' && T.cols.some(c => c.name === 'channelId')) {
      const numeric = T.cols.find(c => c.name === 'channelId')!.type !== 'character varying'; for (const r of (await db.query(`select * from ${q(name)} where "channelId" = $1`, [numeric ? channel.id : String(channel.id)])).rows) add(name, r);
    }
  }
  // 2. what hangs off those rows, to a fixed point. Only downwards, and never out of a platform table.
  const walkable = (t: string, parent: string) => !NOT_COPIED.has(t) && !['platform', 'cell', 'system'].includes(scopeOf(t) ?? 'platform') && (scopeOf(t) !== 'identity' || scopeOf(parent) === 'identity' || parent === 'customer' || parent === 'role');
  for (let changed = true; changed;) {
    changed = false;
    for (const e of s.edges) {
      const parentRows = rows.get(e.parent); if (!parentRows?.size || !walkable(e.child, e.parent) || scopeOf(e.parent) === 'platform') continue; const T = s.tables.get(e.child)!;
      const ids = [...parentRows.values()].map(r => r.id); if (ids.some(i => i === undefined)) continue;
      for (const r of await byIds(e.child, e.col, ids)) { if (e.child === 'user_roles_role') { const role = rows.get('role'); if (!role?.has(String(r.roleId))) continue; } if (add(e.child, r)) changed = true; }
      void T;
    }
    // customers and staff point UP to their user: pull the user, and then what hangs off the user (authentication method, administrator)
    for (const e of s.edges) if (scopeOf(e.parent) === 'identity' && rows.get(e.child)?.size && scopeOf(e.child) !== 'identity') { const ids = [...new Set([...rows.get(e.child)!.values()].map(r => r[e.col]).filter(v => v != null))]; for (const r of await byIds(e.parent, 'id', ids)) if (add(e.parent, r)) changed = true; }
  }
  // derived rows keep only members that are this merchant's
  for (const t of DERIVED) { const m = rows.get(t); if (!m) continue; const own = s.edges.filter(e => e.child === t); for (const [k, r] of [...m]) if (!own.every(e => rows.get(e.parent)?.has(String(r[e.col])))) m.delete(k); }
  return { rows, channel, platformLinks, rootCollections: new Set((await db.query(`select id from collection where "isRoot" = true`)).rows.map(r => String(r.id))) };
}

/** Rows referenced by the collected set that are neither collected nor platform rows. Each one is a cross-merchant reference. */
export function dangling(s: Schema, rows: Collected, rootCollections: Set<string> = new Set()): string[] {
  const out: string[] = [];
  for (const e of s.edges) {
    const child = rows.get(e.child); if (!child?.size) continue; const parentScope = scopeOf(e.parent); if (parentScope === 'platform') continue; const have = rows.get(e.parent);
    for (const r of child.values()) { const v = r[e.col]; if (v == null) continue; if (have?.has(String(v))) continue; if (e.parent === 'collection' && rootCollections.has(String(v))) continue; const nullable = s.tables.get(e.child)!.cols.find(c => c.name === e.col)!.nullable;
      if (!nullable || parentScope !== 'identity') out.push(`${e.child}.${e.col}=${v} -> ${e.parent} (not this merchant's)`); }
  }
  return out;
}

/** Source platform id -> target platform id, by natural key, for every platform row the merchant's rows reference. */
async function platformMap(src: Client, dst: Client, s: Schema, rows: Collected, roots: Set<string>): Promise<Map<string, Map<string, string>>> {
  const maps = new Map<string, Map<string, string>>(); const missing: string[] = [];
  // the root collection is each cell's own (every collection hangs off it): map it to the target's
  const targetRoot = (await dst.query(`select id from collection where "isRoot" = true`)).rows[0]?.id; if (roots.size && targetRoot == null) throw new Error('The target cell has no root collection.');
  if (roots.size) maps.set('collection', new Map([...roots].map(r => [r, String(targetRoot)])));
  for (const e of s.edges) {
    if (e.parent === 'collection') continue; if (scopeOf(e.parent) !== 'platform' || !PLATFORM_KEYS[e.parent]) continue; const child = rows.get(e.child); if (!child?.size) continue; const keys = PLATFORM_KEYS[e.parent]; const m = maps.get(e.parent) ?? maps.set(e.parent, new Map()).get(e.parent)!;
    for (const id of new Set([...child.values()].map(r => r[e.col]).filter(v => v != null).map(String))) {
      // the merchant's own channel is copied, not mapped; the platform's default channel (every owned row is also linked to it) is mapped by code
      if (m.has(id) || (e.parent === 'channel' && rows.get('channel')?.has(id))) continue; const sr = (await src.query(`select * from ${q(e.parent)} where id = $1`, [id])).rows[0]; if (!sr) { missing.push(`${e.parent} ${id}`); continue; }
      const tr = (await dst.query(`select id from ${q(e.parent)} where ${keys.map((k, i) => `${q(k)} is not distinct from $${i + 1}`).join(' and ')}`, keys.map(k => sr[k]))).rows[0];
      if (!tr) missing.push(`${e.parent} ${keys.map(k => `${k}=${sr[k]}`).join(',')}`); else m.set(id, String(tr.id));
    }
  }
  if (missing.length) throw new Error(`The target cell lacks platform rows this merchant uses: ${[...new Set(missing)].slice(0, 6).join('; ')}. Set the target cell up first.`);
  return maps;
}
const mapped = (s: Schema, rows: Collected, maps: Map<string, Map<string, string>>) => {
  const out: Collected = new Map();
  for (const [t, m] of rows) { const copy = new Map<string, Row>(); const fk = s.edges.filter(e => e.child === t && maps.has(e.parent)); for (const [k, r] of m) { const x = { ...r }; for (const e of fk) if (x[e.col] != null) { const to = maps.get(e.parent)!.get(String(x[e.col])); if (to !== undefined) x[e.col] = typeof x[e.col] === 'number' ? Number(to) : to; } copy.set(k, x); } out.set(t, copy); }
  return out;
};
function insertOrder(s: Schema, tables: string[]): string[] {
  const set = new Set(tables); const deps = new Map(tables.map(t => [t, new Set(s.edges.filter(e => e.child === t && e.parent !== t && set.has(e.parent)).map(e => e.parent))])); const out: string[] = [];
  while (out.length < tables.length) { const ready = tables.filter(t => !out.includes(t) && [...deps.get(t)!].every(p => out.includes(p))); if (!ready.length) throw new Error(`Foreign-key cycle among ${tables.filter(t => !out.includes(t)).join(', ')}`); out.push(...ready.sort()); }
  return out;
}
const prepare = (T: Table, r: Row) => T.cols.map(c => { const v = r[c.name]; return v != null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) ? JSON.stringify(v) : v; });

/** Copies the merchant into `dst`. One transaction on the target: either all of it arrives or none. Refuses on any collision or foreign reference. */
export async function copyMerchant(src: Client, dst: Client, channelCode: string): Promise<{ tables: number; rows: number }> {
  const s = await readSchema(src); assertCompatible(s, await readSchema(dst));
  const { rows, channel, platformLinks, rootCollections } = await collect(src, s, channelCode); const bad = dangling(s, rows, rootCollections); if (bad.length) throw new Error(`Refusing to copy: the merchant's data references rows that are not its own (${bad.slice(0, 5).join('; ')}${bad.length > 5 ? `; and ${bad.length - 5} more` : ''}).`);
  if ((await dst.query(`select 1 from channel where code = $1 or token = $2 or id = $3`, [channelCode, channel.token, channel.id])).rowCount) throw new Error('The target already has a channel with this code, token or id.');
  // ids must not collide: this is what makes preserving them safe
  for (const [t, m] of rows) { const T = s.tables.get(t)!; if (T.pk.length !== 1 || !m.size) continue; const hit = (await dst.query(`select ${q(T.pk[0])} k from ${q(t)} where ${q(T.pk[0])} = any($1::${T.cols.find(c => c.name === T.pk[0])!.type === 'character varying' ? 'text[]' : 'int[]'}) limit 3`, [[...m.values()].map(r => String(r[T.pk[0]]))])).rows; if (hit.length) throw new Error(`Id collision in ${t} (${hit.map(h => h.k).join(', ')}): the two cells' id ranges overlap, so this merchant cannot be copied here without renumbering.`); }
  await dst.query('begin'); let n = 0; let order: string[] = [];
  try {
    // A cell has no root collection until its first collection is made. If the target has none, it takes the source's (its id is in the source cell's own range, so it cannot collide), with its translation and closure row.
    if (rootCollections.size && !(await dst.query(`select 1 from collection where "isRoot" = true`)).rowCount) {
      const rid = [...rootCollections][0];
      for (const t of ['collection', 'collection_translation', 'collection_closure']) {
        const T = s.tables.get(t)!; const col = t === 'collection' ? 'id' : t === 'collection_translation' ? 'baseId' : 'id_ancestor';
        for (const r of (await src.query(`select * from ${q(t)} where ${q(col)} = $1${t === 'collection_closure' ? ' and id_descendant = $1' : ''}`, [rid])).rows) { if (t === 'collection') r.parentId = null; await dst.query(`insert into ${q(t)} (${T.cols.map(c => q(c.name)).join(', ')}) values (${T.cols.map((_, i) => `$${i + 1}`).join(', ')})`, prepare(T, r)); }
      }
      const defCh = (await dst.query(`select id from channel where code = '__default_channel__'`)).rows[0]?.id; if (defCh != null) await dst.query(`insert into collection_channels_channel ("collectionId", "channelId") values ($1, $2)`, [rid, defCh]);
    }
    const maps = await platformMap(src, dst, s, rows, rootCollections); const out = mapped(s, rows, maps); order = insertOrder(s, [...out.keys()].filter(t => out.get(t)!.size));
    for (const t of order) {
      const T = s.tables.get(t)!; const self = s.edges.find(e => e.child === t && e.parent === t); const list = [...out.get(t)!.values()]; const cols = T.cols.map(c => q(c.name)).join(', '); const ph = T.cols.map((_, i) => `$${i + 1}`).join(', ');
      // a table that points at itself (collections, aggregate orders): parents first, so no deferred constraint is needed
      const sorted = self ? orderSelf(list, T, self.col) : list;
      for (const r of sorted) { await dst.query(`insert into ${q(t)} (${cols}) values (${ph})`, prepare(T, r)); n++; }
    }
    // the shared payment method and platform roles are the target's own rows, linked to the new channel
    for (const id of platformLinks.paymentMethodIds) { const code = (await src.query(`select code from payment_method where id = $1`, [id])).rows[0].code; const tid = (await dst.query(`select id from payment_method where code = $1`, [code])).rows[0]?.id; if (!tid) throw new Error('The target cell has no shared payment method.'); await dst.query(`insert into payment_method_channels_channel ("paymentMethodId", "channelId") values ($1, $2)`, [tid, channel.id]); }
    if (platformLinks.rootCollection) { const root = (await dst.query(`select id from collection where "isRoot" = true`)).rows[0]?.id; if (root == null) throw new Error('The target cell has no root collection.'); await dst.query(`insert into collection_channels_channel ("collectionId", "channelId") values ($1, $2)`, [root, channel.id]); }
    for (const code of platformLinks.roleCodes) { const tid = (await dst.query(`select id from role where code = $1`, [code])).rows[0]?.id; if (!tid) throw new Error(`The target cell has no ${code}.`); await dst.query(`insert into role_channels_channel ("roleId", "channelId") values ($1, $2)`, [tid, channel.id]); }
    await dst.query('commit');
  } catch (e) { await dst.query('rollback'); throw e; }
  return { tables: order.length, rows: n };
}
function orderSelf(list: Row[], T: Table, col: string): Row[] { const pk = T.pk[0]; const have = new Set(list.map(r => String(r[pk]))); const done = new Set<string>(); const out: Row[] = []; let left = [...list];
  while (left.length) { const ready = left.filter(r => r[col] == null || !have.has(String(r[col])) || done.has(String(r[col]))); if (!ready.length) throw new Error(`Cycle in ${T.name}.${col}`); for (const r of ready) { out.push(r); done.add(String(r[pk])); } left = left.filter(r => !done.has(String(r[pk]))); } return out; }

const hashRows = (T: Table, m: Map<string, Row>) => { const lines = [...m.values()].map(r => JSON.stringify(T.cols.map(c => { const v = r[c.name]; return v instanceof Date ? v.toISOString() : v ?? null; }))).sort(); return createHash('sha256').update(lines.join('\n')).digest('hex'); };
/** Proof that the copy is the merchant: same tables, same row counts, same content (platform references compared through their mapping). */
export async function verifyMerchant(src: Client, dst: Client, channelCode: string): Promise<{ ok: boolean; counts: Record<string, { source: number; target: number }>; mismatches: string[] }> {
  const s = await readSchema(src); const a = await collect(src, s, channelCode); const b = await collect(dst, s, channelCode); const maps = await platformMap(src, dst, s, a.rows, a.rootCollections); const expect = mapped(s, a.rows, maps);
  const counts: Record<string, { source: number; target: number }> = {}; const mismatches: string[] = [];
  for (const t of new Set([...expect.keys(), ...b.rows.keys()])) { const x = expect.get(t) ?? new Map(), y = b.rows.get(t) ?? new Map(); counts[t] = { source: x.size, target: y.size }; if (x.size !== y.size) mismatches.push(`${t}: ${x.size} rows at the source, ${y.size} at the target`); else if (x.size && hashRows(s.tables.get(t)!, x) !== hashRows(s.tables.get(t)!, y)) mismatches.push(`${t}: same count but different content`); }
  const links = (r: PlatformLinks) => JSON.stringify([[...r.roleCodes].sort(), r.paymentMethodIds.length, r.rootCollection]); if (links(a.platformLinks) !== links(b.platformLinks)) mismatches.push('platform links differ (shared payment method or platform roles)');
  return { ok: mismatches.length === 0, counts, mismatches };
}

/** Removes the merchant from `db`, in reverse dependency order, in one transaction. Used to roll a copy back and, after approval, to remove the old copy. */
export async function discardMerchant(db: Client, channelCode: string): Promise<number> {
  const s = await readSchema(db); if (!(await db.query(`select 1 from channel where code = $1`, [channelCode])).rowCount) return 0;
  const { rows, channel } = await collect(db, s, channelCode); const order = insertOrder(s, [...rows.keys()].filter(t => rows.get(t)!.size)).reverse(); let n = 0;
  await db.query('begin');
  try {
    await db.query(`delete from payment_method_channels_channel where "channelId" = $1`, [channel.id]); await db.query(`delete from role_channels_channel where "channelId" = $1`, [channel.id]); await db.query(`delete from collection_channels_channel where "channelId" = $1 and "collectionId" in (select id from collection where "isRoot")`, [channel.id]);
    // derived rows that mention the merchant from either side (another merchant's rule collection may list this merchant's variants)
    for (const t of DERIVED) for (const e of s.edges.filter(x => x.child === t)) { const ids = [...(rows.get(e.parent)?.values() ?? [])].map(r => r.id); if (ids.length) await db.query(`delete from ${q(t)} where ${q(e.col)} = any($1::int[])`, [ids]); }
    for (const t of ['session', 'search_index_item', 'oss_merchant']) { const T = s.tables.get(t); if (!T) continue; const col = t === 'session' ? 'activeChannelId' : t === 'oss_merchant' ? 'channelId' : 'channelId'; const val = t === 'oss_merchant' ? String(channel.id) : channel.id; await db.query(`delete from ${q(t)} where ${q(col)} = $1`, [val]); }
    for (const t of order) { const T = s.tables.get(t)!; const self = s.edges.find(e => e.child === t && e.parent === t); const list = [...rows.get(t)!.values()]; const ordered = self ? orderSelf(list, T, self.col).reverse() : list; for (const r of ordered) { const w = T.pk.map((c, i) => `${q(c)} = $${i + 1}`).join(' and '); await db.query(`delete from ${q(t)} where ${w}`, T.pk.map(c => r[c])); n++; } }
    await db.query('commit');
  } catch (e) { await db.query('rollback'); throw e; }
  return n;
}
