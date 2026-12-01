import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { WhatsappService } from './whatsapp.service';
import { WhatsappMessageStatus } from './entities/whatsapp-message.entity';
import { AuthGuard } from '../auth/auth.guard';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { Permissions } from '../../shared/decorators/permissions.decorator';
import { MetaWhatsappService } from '../../shared/services/meta-whatsapp.service';
import { BulkDispatchService } from './bulk-dispatch.service';
import { BULK_DEFAULTS } from './anti-ban.constants';

@Controller('whatsapp')
export class WhatsappController {
  constructor(
    private service: WhatsappService,
    private meta: MetaWhatsappService,
    private bulk: BulkDispatchService,
  ) {}

  @Get('messages')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async list(
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('monthlyChargeId') monthlyChargeId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findAll({
      status: status as WhatsappMessageStatus,
      customerId,
      monthlyChargeId,
      limit: limit ? Number(limit) : 100,
    });
  }

  @Get('messages/:id')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async findOne(@Param('id') id: string) {
    return this.service.findById(id);
  }

  @Get('instance-status')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async status() {
    return this.service.getInstanceStatus();
  }

  /**
   * Compat: Cloud API não usa QR. Retorna connected se as credenciais Meta
   * estiverem válidas.
   */
  @Get('instance/qr')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async qr() {
    return this.service.getInstanceQR();
  }

  @Post('instance/logout')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'edit')
  async logout() {
    return this.service.logoutInstance();
  }

  @Post('send')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'edit')
  async send(@Body() body: { phone: string; text: string; templateKey?: string; mediaUrl?: string; mediaCaption?: string }) {
    return this.service.sendText(body);
  }

  @Post('bulk/dispatch')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'edit')
  async bulkDispatch(
    @Body()
    body: {
      customerIds?: string[];
      contactIds?: string[];
      text: string;
      templateId?: string;
    },
  ) {
    return this.bulk.createBulk(body);
  }

  @Get('bulk/status')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async bulkStatus(@Query('dispatchId') dispatchId: string) {
    return this.bulk.getDispatchStatus(dispatchId);
  }

  @Get('bulk/limits')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('whatsapp', 'view')
  async bulkLimits() {
    return BULK_DEFAULTS;
  }

  /**
   * Handshake do webhook Meta (GET).
   * Configure no App Dashboard:
   *   Callback URL: https://<api>/api/whatsapp/webhook/meta
   *   Verify Token: o mesmo de Configurações › Integrações.
   */
  @Get('webhook/meta')
  async webhookVerify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
    @Res() res?: any,
  ) {
    const ok = this.meta.verifyWebhookChallenge(mode, token, challenge);
    if (ok == null) {
      return res.status(403).send('Forbidden');
    }
    return res.status(200).send(ok);
  }

  /**
   * Eventos de status (sent/delivered/read/failed) da Cloud API.
   * Sem JWT. Valida X-Hub-Signature-256 quando App Secret estiver preenchido.
   */
  @Post('webhook/meta')
  async webhook(@Body() body: any, @Req() req: any) {
    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    const rawBody: Buffer | undefined = req.rawBody;
    if (!this.meta.verifyWebhookSignature(rawBody, signature)) {
      return { ok: false, message: 'Assinatura inválida' };
    }

    const updates = this.meta.parseStatusUpdates(body);
    for (const u of updates) {
      const status = this.mapMetaStatus(u.status);
      if (!status) continue;
      await this.service.updateFromWebhook(u.messageId, status, u.errorMessage);
    }
    return { ok: true };
  }

  /** Mantido por compatibilidade com callbacks antigos da Z-API (no-op). */
  @Post('webhook/zapi')
  async webhookLegacyZapi() {
    return { ok: true, deprecated: true, message: 'Use /api/whatsapp/webhook/meta' };
  }

  private mapMetaStatus(s: string): WhatsappMessageStatus | null {
    const v = String(s || '').toLowerCase();
    if (v === 'sent') return WhatsappMessageStatus.SENT;
    if (v === 'delivered') return WhatsappMessageStatus.DELIVERED;
    if (v === 'read') return WhatsappMessageStatus.READ;
    if (v === 'failed') return WhatsappMessageStatus.FAILED;
    return null;
  }
}
