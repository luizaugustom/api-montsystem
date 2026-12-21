import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Customer } from '../entities/customer.entity';
import { WhatsappService } from '../../whatsapp/whatsapp.service';
import { WhatsappMessageStatus } from '../../whatsapp/entities/whatsapp-message.entity';

const DEFAULT_TERMS_URL = 'https://www.montsoftwares.com/termos';

@Injectable()
export class CustomerWelcomeListener {
  private readonly logger = new Logger(CustomerWelcomeListener.name);

  constructor(private whatsapp: WhatsappService) {}

  @OnEvent('customer.created')
  async handleCustomerCreated(customer: Customer) {
    await this.sendWelcome(customer);
  }

  /** Envia (ou reenvia) boas-vindas + termos via template Meta. */
  async sendWelcome(customer: Customer): Promise<{ ok: boolean; error?: string }> {
    const monthly = Number(customer?.monthlyValue ?? 0);
    if (!Number.isFinite(monthly) || monthly <= 0) {
      return { ok: false, error: 'Cliente sem valor mensal — boas-vindas só para mensalistas.' };
    }
    if (!customer.phone) {
      this.logger.warn(
        `customer.created com mensalidade mas sem telefone; boas-vindas não enviadas (id=${customer.id})`,
      );
      return { ok: false, error: 'Cliente sem telefone.' };
    }

    const linkTermos = (process.env.TERMS_URL || DEFAULT_TERMS_URL).replace(/\/$/, '');

    try {
      const msg = await this.whatsapp.sendTemplate({
        phone: customer.phone,
        templateKey: 'boas_vindas_mensalidade',
        variables: {
          cliente_nome: customer.name,
          link_termos: linkTermos,
        },
        customerId: customer.id,
      });
      if (msg.status === WhatsappMessageStatus.FAILED) {
        this.logger.warn(
          `Boas-vindas WhatsApp falhou para ${customer.phone} (id=${customer.id}): ${msg.errorMessage}`,
        );
        return { ok: false, error: msg.errorMessage || 'Falha no envio' };
      }
      this.logger.log(`Boas-vindas + termos enviados para ${customer.phone} (id=${customer.id})`);
      return { ok: true };
    } catch (e: any) {
      this.logger.warn(`Falha ao enviar boas-vindas WhatsApp: ${e?.message || e}`);
      return { ok: false, error: e?.message || String(e) };
    }
  }
}
