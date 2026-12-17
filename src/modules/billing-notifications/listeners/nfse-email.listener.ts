import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import axios from 'axios';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import dayjs from 'dayjs';
import { NfseEntity } from '../../nfse/entities/nfse.entity';
import { MonthlyCharge } from '../../monthly-charges/entities/monthly-charge.entity';
import { EmailService } from '../../../shared/services/email.service';
import { renderNfseAutorizada } from '../../../shared/templates/email/email-templates';
import { BillingNotificationsRepository } from '../billing-notifications.repository';
import { BillingNotificationKind } from '../entities/billing-notification.entity';

/**
 * E-mail ao cliente quando a NFS-e é autorizada após o pagamento.
 * Assunto amigável + PDF em anexo quando disponível.
 */
@Injectable()
export class NfseEmailListener {
  private readonly logger = new Logger(NfseEmailListener.name);

  constructor(
    private email: EmailService,
    private notifRepo: BillingNotificationsRepository,
    @InjectRepository(MonthlyCharge)
    private monthlyRepo: Repository<MonthlyCharge>,
  ) {}

  @OnEvent('nfse.authorized')
  async handleNfseAuthorized(payload: { nfse: NfseEntity; monthlyCharge?: MonthlyCharge }) {
    const { nfse, monthlyCharge } = payload || {};
    if (!nfse) return;
    if (!monthlyCharge) {
      this.logger.warn(`nfse.authorized sem monthlyCharge — pulando (nfse ${nfse.id})`);
      return;
    }

    let charge = monthlyCharge;
    if (!charge.customer) {
      const reloaded = await this.monthlyRepo.findOne({
        where: { id: charge.id },
        relations: ['customer'],
      });
      if (!reloaded) {
        this.logger.warn(`Mensalidade ${monthlyCharge.id} não encontrada`);
        return;
      }
      charge = reloaded;
    }

    if (!charge.customer) {
      this.logger.warn(`Mensalidade ${monthlyCharge.id} sem cliente vinculado`);
      return;
    }

    const customer = charge.customer;

    const existing = await this.notifRepo.findExisting(
      charge.id,
      BillingNotificationKind.NFSE_AUTHORIZED,
    );
    if (existing) {
      this.logger.log(`NFSe já notificada para mensalidade ${charge.id} — pulando`);
      return;
    }

    if (!customer.email) {
      this.logger.warn(`Cliente ${customer.name} sem email — NFSe não enviada`);
      return;
    }

    const attachments: Array<{ filename: string; path?: string; content?: Buffer }> = [];
    let tempPdf: string | undefined;

    try {
      if (nfse.urlPdf && /^https?:\/\//i.test(nfse.urlPdf)) {
        const pdfRes = await axios.get(nfse.urlPdf, {
          responseType: 'arraybuffer',
          timeout: 30000,
          validateStatus: () => true,
        });
        if (pdfRes.status >= 200 && pdfRes.status < 300 && pdfRes.data) {
          tempPdf = path.join(os.tmpdir(), `nfse-${nfse.id}-${Date.now()}.pdf`);
          await fs.writeFile(tempPdf, Buffer.from(pdfRes.data));
          attachments.push({
            filename: `nota-fiscal-${nfse.nfseNumber || nfse.id}.pdf`,
            path: tempPdf,
          });
        }
      }
    } catch (e: any) {
      this.logger.warn(`PDF da NFSe ${nfse.id} indisponível para anexo: ${e?.message}`);
    }

    try {
      await this.email.sendCustom({
        to: customer.email,
        subject: 'A sua nota fiscal chegou 📄',
        html: renderNfseAutorizada(nfse, customer, charge),
        attachments: attachments.length
          ? attachments.map((a) => ({ filename: a.filename, path: a.path! }))
          : undefined,
      });
    } catch (e: any) {
      this.logger.error(`Falha email NFSe ${nfse.id}: ${e?.message}`);
      return;
    } finally {
      if (tempPdf) {
        try {
          await fs.unlink(tempPdf);
        } catch {
          /* ignore */
        }
      }
    }

    await this.notifRepo.create({
      monthlyChargeId: charge.id,
      customerId: customer.id,
      kind: BillingNotificationKind.NFSE_AUTHORIZED,
      emailSent: true,
      whatsappSent: false,
    });

    this.logger.log(
      `📧 NFSe ${nfse.nfseNumber || nfse.id} enviada por email para ${customer.name} (mensalidade ${charge.id})`,
    );
  }
}
