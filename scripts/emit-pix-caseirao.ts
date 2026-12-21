/**
 * Emite PIX CobV (produção) para INDUSTRIA DE SALGADOS CASEIRAO LTDA
 * e imprime o copia-e-cola.
 */
import * as path from 'path';
require('dotenv').config({ path: path.join(process.cwd(), '.env') });

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { IntegrationsStorage } from '../src/modules/integrations/integrations-storage';
import { MonthlyChargesRepository } from '../src/modules/monthly-charges/monthly-charges.repository';
import { MonthlyChargeStatus } from '../src/modules/monthly-charges/entities/monthly-charge.entity';
import { BoletosService } from '../src/modules/boletos/boletos.service';
import { CustomersRepository } from '../src/modules/customers/customers.repository';

const CUSTOMER_ID = 'e27a8aa0-9473-436d-aa7a-27782761a023';
const COMPETENCIA = '2026-12-01';
const VENCIMENTO = '2026-12-20';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  try {
    const integrations = app.get(IntegrationsStorage);
    const customers = app.get(CustomersRepository);
    const chargesRepo = app.get(MonthlyChargesRepository);
    const boletos = app.get(BoletosService);

    const inter = integrations.getOne('banco-inter');
    if (inter.ambiente !== 'producao') {
      console.log(`Alterando Inter ambiente: ${inter.ambiente} → producao`);
      await integrations.save({
        'banco-inter': { ...inter, ambiente: 'producao' },
      });
    }
    const cfg = integrations.getOne('banco-inter');
    console.log('Inter ambiente:', cfg.ambiente, '| chavePix:', cfg.chavePix);

    const customer = await customers.findOne(CUSTOMER_ID);
    if (!customer) throw new Error('Cliente Caseirão não encontrado');
    console.log('Cliente:', customer.name, '| R$', customer.monthlyValue, '|', customer.paymentMethod);

    let charge = await chargesRepo.findExisting(CUSTOMER_ID, COMPETENCIA);
    if (!charge) {
      const valorCents = Math.round(Number(customer.monthlyValue) * 100);
      charge = await chargesRepo.create({
        customerId: CUSTOMER_ID,
        competencia: COMPETENCIA,
        valorCents,
        vencimento: VENCIMENTO,
        status: MonthlyChargeStatus.PENDING,
      });
      console.log('Mensalidade criada:', charge.id, valorCents, 'cents');
    } else {
      console.log('Mensalidade já existia:', charge.id, 'boletoId=', charge.boletoId);
    }

    if (charge.boletoId) {
      const existing = await boletos.findOne(charge.boletoId);
      console.log('\n=== PIX JÁ EMITIDO ===');
      console.log('txid:', existing?.nossoNumero);
      console.log('status:', existing?.status);
      console.log('copiaCola:\n' + (existing?.linhaDigitavel || existing?.payloadJson?.pixCopiaCola || '(vazio)'));
      return;
    }

    // Inter exige txid entre 26 e 35 chars [a-zA-Z0-9]
    const nossoNumero = (`caseiraopix${Date.now()}xxxxxxxx`).replace(/\W/g, '').slice(0, 32);
    const issued = await boletos.issue({ monthlyChargeId: charge.id, nossoNumero });
    console.log('\n=== PIX EMITIDO ===');
    console.log('txid:', issued.nossoNumero);
    console.log('status:', issued.status);
    console.log('vencimento:', issued.vencimento);
    console.log('valorCents:', issued.valorCents);
    const copia =
      issued.linhaDigitavel ||
      (issued.payloadJson as any)?.pixCopiaCola ||
      '';
    console.log('\n--- PIX COPIA E COLA ---\n');
    console.log(copia);
    console.log('\n--- FIM ---');
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e?.response?.data || e?.message || e);
  process.exit(1);
});
