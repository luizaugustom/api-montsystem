import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Garante a tabela billing_notifications + enum kind (incl. OVERDUE_3_DAYS).
 *
 * Em alguns ambientes a tabela/enum nunca existiu (só TypeORM sync local);
 * em outros o enum já existe sem OVERDUE_3_DAYS.
 */
export class AddBillingNotificationOverdue3Days1797000000000 implements MigrationInterface {
  name = 'AddBillingNotificationOverdue3Days1797000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const enumExists: Array<{ exists: boolean }> = await queryRunner.query(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'billing_notifications_kind_enum'
      ) AS "exists"
    `);

    if (!enumExists[0]?.exists) {
      await queryRunner.query(`
        CREATE TYPE "public"."billing_notifications_kind_enum" AS ENUM(
          'BOLETO_PRE_EMITTED',
          'DUE_DATE',
          'OVERDUE_3_DAYS',
          'OVERDUE_5_DAYS',
          'NFSE_AUTHORIZED'
        )
      `);
    } else {
      await queryRunner.query(
        `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'OVERDUE_3_DAYS'`,
      );
      await queryRunner.query(
        `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'OVERDUE_5_DAYS'`,
      );
      await queryRunner.query(
        `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'NFSE_AUTHORIZED'`,
      );
      await queryRunner.query(
        `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'BOLETO_PRE_EMITTED'`,
      );
      await queryRunner.query(
        `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'DUE_DATE'`,
      );
    }

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "billing_notifications" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "monthlyChargeId" uuid NOT NULL,
        "customerId" uuid NOT NULL,
        "kind" "public"."billing_notifications_kind_enum" NOT NULL,
        "sentAt" TIMESTAMP NOT NULL DEFAULT now(),
        "whatsappSent" boolean NOT NULL DEFAULT false,
        "emailSent" boolean NOT NULL DEFAULT false,
        "errorMessage" text,
        CONSTRAINT "PK_billing_notifications" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "IDX_billing_notifications_charge_kind"
      ON "billing_notifications" ("monthlyChargeId", "kind")
    `);

    // FKs: só cria se ainda não existirem (IF NOT EXISTS não existe p/ constraints).
    await queryRunner.query(`
      DO $$ BEGIN
        ALTER TABLE "billing_notifications"
          ADD CONSTRAINT "FK_billing_notifications_monthly_charge"
          FOREIGN KEY ("monthlyChargeId") REFERENCES "monthly_charges"("id")
          ON DELETE CASCADE ON UPDATE NO ACTION;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    await queryRunner.query(`
      DO $$ BEGIN
        ALTER TABLE "billing_notifications"
          ADD CONSTRAINT "FK_billing_notifications_customer"
          FOREIGN KEY ("customerId") REFERENCES "customers"("id")
          ON DELETE CASCADE ON UPDATE NO ACTION;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "billing_notifications"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."billing_notifications_kind_enum"`);
  }
}
