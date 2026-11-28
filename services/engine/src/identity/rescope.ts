import type { DataSource } from 'typeorm';
import { looksScoped, scopeEmail } from './scope.ts';

export interface RescopeResult { customers: number; users: number; applied: boolean; conflicts: string[] }

/**
 * Brings shopper accounts that were created BEFORE merchant scoping was switched on into the scoped form, for one merchant (channel). Staff accounts are never touched: an administrator
 * is a user with an administrator row, and is skipped. Dry run unless `apply`. Runs in one transaction, so it is all or nothing, and refuses if two accounts would end up with the same identity.
 * Needed once per existing cell before IDENTITY_SCOPING is switched on; a cell that has never had shopper accounts needs nothing.
 */
export async function rescope(ds: DataSource, channelCode: string, apply: boolean): Promise<RescopeResult> {
  const q = ds.createQueryRunner(); await q.connect(); await q.startTransaction();
  try {
    const rows: { cid: number; email: string; uid: number | null; ident: string | null; isAdmin: boolean }[] = await q.query(
      `SELECT c.id AS cid, c."emailAddress" AS email, u.id AS uid, u.identifier AS ident, EXISTS (SELECT 1 FROM administrator a WHERE a."userId" = u.id) AS "isAdmin"
         FROM customer c JOIN customer_channels_channel cc ON cc."customerId" = c.id JOIN channel ch ON ch.id = cc."channelId" AND ch.code = $1 LEFT JOIN "user" u ON u.id = c."userId" WHERE c."deletedAt" IS NULL`, [channelCode]);
    const placeholder = (v: string | null) => !!v && /@erased\.invalid$/.test(v);   // an erased account holds a placeholder, not an address
    const customers = rows.filter(r => !looksScoped(r.email) && !placeholder(r.email)); const users = rows.filter(r => r.uid != null && !r.isAdmin && r.ident && !looksScoped(r.ident) && !placeholder(r.ident));
    const target = new Map<string, number>(); const conflicts: string[] = [];
    for (const r of customers) { const t = scopeEmail(r.email, channelCode); if (target.has(t)) conflicts.push(`two customers share ${r.email}`); target.set(t, r.cid); }
    for (const r of customers) { const t = scopeEmail(r.email, channelCode); const clash = await q.query(`SELECT id FROM customer WHERE LOWER("emailAddress") = $1 AND "deletedAt" IS NULL AND id <> $2`, [t, r.cid]); if (clash.length) conflicts.push(`${r.email} already exists scoped`); }
    if (conflicts.length || !apply) { await q.rollbackTransaction(); return { customers: customers.length, users: users.length, applied: false, conflicts }; }
    for (const r of customers) await q.query(`UPDATE customer SET "emailAddress" = $1 WHERE id = $2`, [scopeEmail(r.email, channelCode), r.cid]);
    for (const r of users) await q.query(`UPDATE "user" SET identifier = $1 WHERE id = $2`, [scopeEmail(r.ident!, channelCode), r.uid]);
    await q.commitTransaction(); return { customers: customers.length, users: users.length, applied: true, conflicts };
  } catch (e) { if (q.isTransactionActive) await q.rollbackTransaction(); throw e; } finally { await q.release(); }
}
