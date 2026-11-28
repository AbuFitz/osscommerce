import {MigrationInterface, QueryRunner} from "typeorm";

/** Whether the shopper agreed to marketing email at checkout. Additive and nullable. */
export class MarketingConsent1795900000000 implements MigrationInterface {
   public async up(queryRunner: QueryRunner): Promise<any> {
        await queryRunner.query(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS "customFieldsMarketingconsent" boolean`, undefined);
   }
   public async down(queryRunner: QueryRunner): Promise<any> {
        await queryRunner.query(`ALTER TABLE "order" DROP COLUMN IF EXISTS "customFieldsMarketingconsent"`, undefined);
   }
}
