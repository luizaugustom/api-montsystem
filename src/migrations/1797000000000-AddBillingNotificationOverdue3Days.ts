import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Inclui OVERDUE_3_DAYS no enum de billing_notifications.kind.
 * Nome do tipo segue o padrão TypeORM: {table}_{column}_enum.
 */
export class AddBillingNotificationOverdue3Days1797000000000 implements MigrationInterface {
  name = 'AddBillingNotificationOverdue3Days1797000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."billing_notifications_kind_enum" ADD VALUE IF NOT EXISTS 'OVERDUE_3_DAYS'`,
    );
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres não remove valor de enum com segurança; no-op.
  }
}
