/** Anything that can run a query: a pg Client (result has .rows) or a function adapter. */
export interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }
type Client = Queryable;

/**
 * Every cell allocates database ids from its own range, so a merchant can move between cells KEEPING its ids (mover.ts depends on this). Ids are Vendure's 32-bit serials, so the ranges share 2,147,483,647:
 * cell `index` owns ids from index*size+1 to (index+1)*size on every table. `size` is the number of ids per table per cell and is a deliberate choice, not a constant: it trades the number of cells against
 * how many rows of any one kind (products, orders, order lines) a single cell can hold. Index 0 is reserved for cells created before ranges existed (dedicated cells with ids from 1); a merchant on such a
 * cell cannot be moved into a ranged cell without renumbering, and the copy refuses rather than guessing.
 */
export const MAX_ID = 2_147_483_647;
export interface IdRange { index: number; size: number }
export const rangeOf = (r: IdRange) => ({ lo: r.index * r.size + 1, hi: (r.index + 1) * r.size });
export function assertRangeFits(r: IdRange) { if (!Number.isInteger(r.index) || r.index < 0 || !Number.isInteger(r.size) || r.size < 1) throw new Error('Id range needs a non-negative index and a positive size.'); if (rangeOf(r).hi > MAX_ID) throw new Error(`Cell index ${r.index} with ${r.size} ids per table does not fit in 32-bit ids (maximum ${MAX_ID}). Lower the size or the number of cells.`); }

async function serials(db: Client) { return (await db.query(`select c.relname t, a.attname col, pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) seq from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'migrations' and a.attname = 'id' and pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) is not null order by 1`)).rows as { t: string; col: string; seq: string }[]; }

/** Moves every id sequence into the cell's range. Refuses if any table already holds ids outside it, unless the table is empty. Dry run unless `apply`. */
export async function applyIdRange(db: Client, r: IdRange, apply: boolean): Promise<{ sequences: number; conflicts: string[] }> {
  assertRangeFits(r); const { lo, hi } = rangeOf(r); const conflicts: string[] = []; const todo: { seq: string; empty: boolean }[] = [];
  for (const s of await serials(db)) {
    // Already configured for this range: nothing to do, and the rows are none of our business. After merchants have been moved in from other cells the table legitimately holds ids from their ranges.
    const cur = (await db.query(`select min_value::bigint lo, max_value::bigint hi from pg_sequences where schemaname || '.' || sequencename = replace($1, '"', '')`, [s.seq])).rows[0]; if (cur && Number(cur.lo) === lo && Number(cur.hi) === hi) continue;
    const row = (await db.query(`select min(id) lo, max(id) hi from "${s.t}"`)).rows[0]; if (row.lo != null && (row.lo < lo || row.hi > hi)) conflicts.push(`${s.t} holds ids ${row.lo}..${row.hi}, outside ${lo}..${hi}`); else todo.push({ seq: s.seq, empty: row.lo == null });
  }
  if (conflicts.length || !apply) return { sequences: todo.length, conflicts };
  await db.query('begin'); try { for (const s of todo) { // Re-running on a cell that already holds data must NEVER rewind a sequence: only an empty table is restarted at the bottom of the range.
      await db.query(`alter sequence ${s.seq} as integer start with ${lo} minvalue ${lo} maxvalue ${hi}${s.empty ? ` restart with ${lo}` : ''}`); } await db.query('commit'); } catch (e) { await db.query('rollback'); throw e; }
  return { sequences: todo.length, conflicts };
}
/** Boot check: every id sequence of a cell configured with a range must allocate inside it. Rows are NOT checked: a cell that has received merchants from other cells holds ids from their ranges by design, and that must never stop it starting. */
export async function checkIdRange(db: Client, r: IdRange): Promise<string[]> {
  assertRangeFits(r); const { lo, hi } = rangeOf(r); const bad: string[] = [];
  for (const s of await serials(db)) { const q = (await db.query(`select min_value::bigint lo, max_value::bigint hi from pg_sequences where schemaname || '.' || sequencename = replace($1, '"', '')`, [s.seq])).rows[0]; if (!q || Number(q.lo) < lo || Number(q.hi) > hi) bad.push(`${s.t}: sequence is ${q?.lo}..${q?.hi}, expected within ${lo}..${hi}`); }
  return bad;
}
