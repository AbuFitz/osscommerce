import { MigrationInterface, QueryRunner } from 'typeorm';

/** Identity uniqueness enforced by the database, not by hoping two requests do not race. Vendure itself has no unique constraint on `user.identifier` or `customer.emailAddress`. */
const IDENTITY_INDEXES = [
  { name: 'UQ_oss_user_identifier', sql: `CREATE UNIQUE INDEX "UQ_oss_user_identifier" ON "user" (LOWER("identifier")) WHERE "deletedAt" IS NULL` },
  { name: 'UQ_oss_customer_email', sql: `CREATE UNIQUE INDEX "UQ_oss_customer_email" ON "customer" (LOWER("emailAddress")) WHERE "deletedAt" IS NULL` },
];

/**
 * Stored identities are merchant-scoped (see src/identity/scope.ts), so a unique index over the whole table means "one account per person per merchant".
 * It refuses to run over existing duplicates rather than choosing which account to keep: that is a human decision.
 */
export class IdentityUniqueness1796000000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    for (const [table, col] of [['user', 'identifier'], ['customer', 'emailAddress']] as const) {
      const dup = await q.query(`SELECT LOWER("${col}") AS v, COUNT(*)::int AS n FROM "${table}" WHERE "deletedAt" IS NULL GROUP BY 1 HAVING COUNT(*) > 1 LIMIT 5`);
      if (dup.length) throw new Error(`Cannot add identity uniqueness: ${table}.${col} has duplicates (e.g. ${dup.map((d: any) => `${d.v} x${d.n}`).join(', ')}). Resolve them first.`);
    }
    for (const i of IDENTITY_INDEXES) await q.query(i.sql);
  }
  async down(q: QueryRunner): Promise<void> { for (const i of IDENTITY_INDEXES) await q.query(`DROP INDEX IF EXISTS "${i.name}"`); }
}
