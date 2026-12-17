import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCustomerAndBoletoPaymentMethod1796000000000 implements MigrationInterface {
  name = 'AddCustomerAndBoletoPaymentMethod1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."customers_paymentmethod_enum" AS ENUM('PIX', 'BOLETO')`,
    );
    await queryRunner.query(
      `ALTER TABLE "customers" ADD "paymentMethod" "public"."customers_paymentmethod_enum" NOT NULL DEFAULT 'PIX'`,
    );

    await queryRunner.query(
      `CREATE TYPE "public"."boletos_paymentmethod_enum" AS ENUM('PIX', 'BOLETO')`,
    );
    await queryRunner.query(
      `ALTER TABLE "boletos" ADD "paymentMethod" "public"."boletos_paymentmethod_enum" NOT NULL DEFAULT 'PIX'`,
    );
    await queryRunner.query(`ALTER TABLE "boletos" ADD "codigoSolicitacao" character varying`);
    await queryRunner.query(
      `CREATE INDEX "IDX_boletos_codigoSolicitacao" ON "boletos" ("codigoSolicitacao")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_boletos_codigoSolicitacao"`);
    await queryRunner.query(`ALTER TABLE "boletos" DROP COLUMN "codigoSolicitacao"`);
    await queryRunner.query(`ALTER TABLE "boletos" DROP COLUMN "paymentMethod"`);
    await queryRunner.query(`DROP TYPE "public"."boletos_paymentmethod_enum"`);

    await queryRunner.query(`ALTER TABLE "customers" DROP COLUMN "paymentMethod"`);
    await queryRunner.query(`DROP TYPE "public"."customers_paymentmethod_enum"`);
  }
}
