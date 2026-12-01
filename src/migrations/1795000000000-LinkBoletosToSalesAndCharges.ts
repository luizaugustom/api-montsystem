import { MigrationInterface, QueryRunner } from 'typeorm';

export class LinkBoletosToSalesAndCharges1795000000000 implements MigrationInterface {
  name = 'LinkBoletosToSalesAndCharges1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1) Pre-flight: garante que não existem boletos avulsos legados.
    //    A coluna `saleId` ainda NÃO existe aqui (é criada no passo 2), então
    //    o pre-flight só pode olhar `monthlyChargeId`: depois do ADD COLUMN todo
    //    boleto existente terá `saleId` NULL, e um boleto sem `monthlyChargeId`
    //    ficaria sem nenhum parent — o CHECK abaixo falharia para ele. Abortamos
    //    cedo com mensagem clara.
    const orphans: Array<{ count: string }> = await queryRunner.query(
      `SELECT count(*)::int AS count FROM "boletos" WHERE "monthlyChargeId" IS NULL`,
    );
    const orphanCount = Number(orphans?.[0]?.count ?? 0);
    if (orphanCount > 0) {
      throw new Error(
        `Refusing to apply: ${orphanCount} boleto(s) avulso(s) (sem monthlyChargeId, e ainda sem saleId). ` +
          `Backfill/delete antes de reexecutar.`,
      );
    }

    // 2) boletos.saleId + FK — boleto vinculado à venda
    await queryRunner.query(`ALTER TABLE "boletos" ADD COLUMN "saleId" uuid NULL`);
    await queryRunner.query(
      `ALTER TABLE "boletos" ADD CONSTRAINT "FK_boletos_sale" ` +
        `FOREIGN KEY ("saleId") REFERENCES "sales"("id") ON DELETE SET NULL`,
    );

    // 3) CHECK XOR — todo boleto deve ter exatamente um parent (sale XOR mensalidade).
    //    Reflete a regra de negócio: sem boleto avulso, sem boleto "de ambos".
    await queryRunner.query(
      `ALTER TABLE "boletos" ADD CONSTRAINT "CHK_boleto_exactly_one_origin" ` +
        `CHECK ((("saleId" IS NOT NULL)::int + ("monthlyChargeId" IS NOT NULL)::int) = 1)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // down NÃO restaura o estado "avulso": uma vez aplicado, boleto avulso
    // deixa de ser um estado válido. Rollback real requer SQL manual
    // (DROP da CHECK, DROP da coluna saleId, opcionalmente recriar dados).
    await queryRunner.query(`ALTER TABLE "boletos" DROP CONSTRAINT "CHK_boleto_exactly_one_origin"`);
    await queryRunner.query(`ALTER TABLE "boletos" DROP CONSTRAINT "FK_boletos_sale"`);
    await queryRunner.query(`ALTER TABLE "boletos" DROP COLUMN "saleId"`);
  }
}
