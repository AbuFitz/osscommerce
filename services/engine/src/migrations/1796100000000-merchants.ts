import { MigrationInterface, QueryRunner } from 'typeorm';

/** The cell's table of merchants (see src/cell/merchants.ts): one connected Stripe account and one channel per merchant, both unique. */
export class Merchants1796100000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "oss_merchant" ("storeId" character varying(100) NOT NULL, "channelId" character varying(40) NOT NULL, "account" character varying(60), "publishableKey" character varying(200) NOT NULL DEFAULT '', CONSTRAINT "PK_oss_merchant" PRIMARY KEY ("storeId"), CONSTRAINT "UQ_oss_merchant_channel" UNIQUE ("channelId"), CONSTRAINT "UQ_oss_merchant_account" UNIQUE ("account"))`);
    // Legacy single-merchant checkout state ('checkout', 'checkout:payments', 'checkout:merchant') is re-keyed per merchant at boot, when the merchant is known (see main.ts).
  }
  async down(q: QueryRunner): Promise<void> { await q.query(`DROP TABLE "oss_merchant"`); }
}
