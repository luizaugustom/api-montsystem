import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BoletosService } from './boletos.service';

/**
 * Consulta a API do Inter a cada 2 horas para marcar cobranças pagas.
 * O evento `boleto.paid` dispara emissão automática de NFS-e + e-mail.
 */
@Injectable()
export class BoletosCron {
  private readonly logger = new Logger(BoletosCron.name);

  constructor(private readonly boletos: BoletosService) {}

  @Cron('0 */2 * * *', { name: 'boletos-reconcile-inter', timeZone: 'America/Sao_Paulo' })
  async reconcileJob() {
    this.logger.log('⏰ reconcileJob: consultando pagamentos no Inter');
    try {
      const res = await this.boletos.reconcilePending();
      this.logger.log(
        `⏰ reconcileJob: ${res.checked} cobrancas verificadas, ${res.updated} atualizadas`,
      );
    } catch (e: any) {
      this.logger.error(`reconcileJob falhou: ${e?.message}`);
    }
  }
}
