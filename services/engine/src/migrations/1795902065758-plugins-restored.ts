import {MigrationInterface, QueryRunner} from "typeorm";

/**
 * The cell's own plugins (durable job queue, search index) were silently dropped from the running configuration (mergeConfig replaces arrays), so their tables were never created.
 * They are now carried over, and this creates their tables. It also gives the hand-written indexes of earlier migrations their canonical names.
 */
export class PluginsRestored1795902065758 implements MigrationInterface {

   public async up(queryRunner: QueryRunner): Promise<any> {
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_activity_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_staff_token_hash"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_staff_token_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_segment_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_review_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_review_product"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_review_email"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_trade_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_visit_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_visit_day"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_pageday_channel"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_oss_pageday_day"`, undefined);
        await queryRunner.query(`CREATE TABLE "job_record" ("createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "queueName" character varying NOT NULL, "data" text, "state" character varying NOT NULL, "progress" integer NOT NULL, "result" text, "error" character varying, "startedAt" TIMESTAMP(6), "settledAt" TIMESTAMP(6), "isSettled" boolean NOT NULL, "retries" integer NOT NULL, "attempts" integer NOT NULL, "id" SERIAL NOT NULL, CONSTRAINT "PK_88ce3ea0c9dca8b571450b457a7" PRIMARY KEY ("id"))`, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_86bc376c56af8cefd41a847a95" ON "job_record" ("createdAt") `, undefined);
        await queryRunner.query(`CREATE TABLE "job_record_buffer" ("createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), "bufferId" character varying NOT NULL, "job" text NOT NULL, "id" SERIAL NOT NULL, CONSTRAINT "PK_9a1cfa02511065b32053efceeff" PRIMARY KEY ("id"))`, undefined);
        await queryRunner.query(`CREATE TABLE "search_index_item" ("languageCode" character varying NOT NULL, "enabled" boolean NOT NULL, "productName" character varying NOT NULL, "productVariantName" character varying NOT NULL, "description" text NOT NULL, "slug" character varying NOT NULL, "sku" character varying NOT NULL, "facetIds" text NOT NULL, "facetValueIds" text NOT NULL, "collectionIds" text NOT NULL, "collectionSlugs" text NOT NULL, "channelIds" text NOT NULL, "productPreview" character varying NOT NULL, "productPreviewFocalPoint" text, "productVariantPreview" character varying NOT NULL, "productVariantPreviewFocalPoint" text, "productVariantId" integer NOT NULL, "channelId" integer NOT NULL, "productId" integer NOT NULL, "productAssetId" integer, "productVariantAssetId" integer, "price" integer NOT NULL, "priceWithTax" integer NOT NULL, CONSTRAINT "PK_6470dd173311562c89e5f80b30e" PRIMARY KEY ("languageCode", "productVariantId", "channelId"))`, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_6df70f3f2a566bcdf23c3a211a" ON "search_index_item" ("productId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_6fb55742e13e8082954d0436dc" ON "search_index_item" ("productName") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_d8791f444a8bf23fe4c1bc020c" ON "search_index_item" ("productVariantName") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_9a5a6a556f75c4ac7bfdd03410" ON "search_index_item" ("description") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_3154d677f051f3e07f00782604" ON "oss_activity" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_873477219b043211ce8a0ed734" ON "oss_staff_token" ("channelId") `, undefined);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_85ae7041254dacaec1ab8db72a" ON "oss_staff_token" ("tokenHash") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_6750dae9b33e199875fc6d1aa6" ON "oss_segment" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_015ea3da21929eb4e7ddb40082" ON "oss_review" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_f981aac2b77bccb6a0b9cf7fa7" ON "oss_review" ("productId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_133e0961acdf56f90cd15efa9c" ON "oss_review" ("email") `, undefined);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_7a58b10eea6c87678cc94e2ba6" ON "oss_trade" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_732a6ecf0e9cd9f19fa9f133b4" ON "oss_visit" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_b6366394313095638e9bfb51e0" ON "oss_visit" ("day") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_9959bc2d2985bbd1d5aaa56f09" ON "oss_pageday" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_3e0de307246d2af1a8da391de1" ON "oss_pageday" ("day") `, undefined);
   }

   public async down(queryRunner: QueryRunner): Promise<any> {
        await queryRunner.query(`DROP INDEX "public"."IDX_3e0de307246d2af1a8da391de1"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_9959bc2d2985bbd1d5aaa56f09"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_b6366394313095638e9bfb51e0"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_732a6ecf0e9cd9f19fa9f133b4"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_7a58b10eea6c87678cc94e2ba6"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_133e0961acdf56f90cd15efa9c"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_f981aac2b77bccb6a0b9cf7fa7"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_015ea3da21929eb4e7ddb40082"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_6750dae9b33e199875fc6d1aa6"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_85ae7041254dacaec1ab8db72a"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_873477219b043211ce8a0ed734"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_3154d677f051f3e07f00782604"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_9a5a6a556f75c4ac7bfdd03410"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_d8791f444a8bf23fe4c1bc020c"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_6fb55742e13e8082954d0436dc"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_6df70f3f2a566bcdf23c3a211a"`, undefined);
        await queryRunner.query(`DROP TABLE "search_index_item"`, undefined);
        await queryRunner.query(`DROP TABLE "job_record_buffer"`, undefined);
        await queryRunner.query(`DROP INDEX "public"."IDX_86bc376c56af8cefd41a847a95"`, undefined);
        await queryRunner.query(`DROP TABLE "job_record"`, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_pageday_day" ON "oss_pageday" ("day") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_pageday_channel" ON "oss_pageday" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_visit_day" ON "oss_visit" ("day") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_visit_channel" ON "oss_visit" ("channelId") `, undefined);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_oss_trade_channel" ON "oss_trade" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_review_email" ON "oss_review" ("email") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_review_product" ON "oss_review" ("productId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_review_channel" ON "oss_review" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_segment_channel" ON "oss_segment" ("channelId") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_staff_token_channel" ON "oss_staff_token" ("channelId") `, undefined);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_oss_staff_token_hash" ON "oss_staff_token" ("tokenHash") `, undefined);
        await queryRunner.query(`CREATE INDEX "IDX_oss_activity_channel" ON "oss_activity" ("channelId") `, undefined);
   }

}
