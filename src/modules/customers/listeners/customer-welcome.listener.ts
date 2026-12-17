import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Customer } from '../entities/customer.entity';
import { WhatsappService } from '../../whatsapp/whatsapp.service';

const DEFAULT_TERMS_URL = 'https://www.montsoftwares.com/termos';

@Injectable()
export class CustomerWelcomeListener {
  private readonly logger = new Logger(CustomerWelcomeListener.name);

  constructor(private whatsapp: WhatsappService) {}

  @OnEvent('customer.created')
  async handleCustomerCreated(customer: Customer) {
    const monthly = Number(customer?.monthlyValue ?? 0);
    if (!Number.isFinite(monthly) || monthly <= 0) {
      return;
    }
    if (!customer.phone) {
      this.logger.warn(
        `customer.created com mensalidade mas sem telefone; boas-vindas não enviadas (id=${customer.id})`,
      );
      return;
    }

    const linkTermos = (process.env.TERMS_URL || DEFAULT_TERMS_URL).replace(/\/$/, '');

    try {
      await this.whatsapp.sendTemplate({
        phone: customer.phone,
        templateKey: 'boas_vindas_mensalidade',
        variables: {
          cliente_nome: customer.name,
          link_termos: linkTermos,
        },
        customerId: customer.id,
      });
      this.logger.log(`Boas-vindas + termos enviados para ${customer.phone} (id=${customer.id})`);
    } catch (e: any) {
      this.logger.warn(`Falha ao enviar boas-vindas WhatsApp: ${e?.message || e}`);
    }
  }
}
