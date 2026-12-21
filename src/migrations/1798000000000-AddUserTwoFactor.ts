import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserTwoFactor1798000000000 implements MigrationInterface {
  name = 'AddUserTwoFactor1798000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "twoFactorEnabled" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "twoFactorSecret" text NULL`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "twoFactorPendingSecret" text NULL`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "twoFactorBackupHashes" text NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "twoFactorBackupHashes"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "twoFactorPendingSecret"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "twoFactorSecret"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "twoFactorEnabled"`);
  }
}
