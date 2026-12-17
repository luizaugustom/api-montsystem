import { Body, BadRequestException, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response, Request } from 'express';
import * as fs from 'fs';
import { BoletosService } from './boletos.service';
import { BoletoStatus } from './entities/boleto.entity';
import { AuthGuard } from '../auth/auth.guard';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { Permissions } from '../../shared/decorators/permissions.decorator';
import { IntegrationsStorage } from '../integrations/integrations-storage';

@Controller('boletos')
export class BoletosController {
  constructor(
    private service: BoletosService,
    private integrations: IntegrationsStorage,
  ) {}

  @Get()
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'view')
  async list(
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('monthlyChargeId') monthlyChargeId?: string,
    @Query('saleId') saleId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findAll({
      status: status as BoletoStatus,
      customerId,
      monthlyChargeId,
      saleId,
      startDate,
      endDate,
      limit: limit ? Number(limit) : 100,
    });
  }

  @Get(':id')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'view')
  async findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Get(':id/pdf')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'view')
  async getPdf(@Param('id') id: string, @Res() res: Response) {
    const pdf = await this.service.getPdf(id);
    if (!pdf) {
      return res
        .status(404)
        .json({ message: 'PDF indisponível (PIX usa QR/copia-e-cola; boleto ainda processando?)' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${pdf.filename}"`);
    if (pdf.path) {
      return fs.createReadStream(pdf.path).pipe(res);
    }
    return res.send(pdf.buffer);
  }

  /**
   * Emite boleto vinculado a exatamente uma origem (venda XOR mensalidade).
   * O fluxo avulso (`customerId` + valor) foi removido — toda cobrança precisa
   * estar ligada a uma venda (`POST /sales/:id/issue-boleto`) ou a uma
   * mensalidade (`POST /monthly-charges/:id/issue-boleto`).
   */
  @Post()
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'edit')
  async issue(
    @Body()
    body: { saleId?: string; monthlyChargeId?: string; nossoNumero?: string },
  ) {
    const hasSale = !!body.saleId;
    const hasCharge = !!body.monthlyChargeId;
    if (hasSale === hasCharge) {
      throw new BadRequestException(
        'Forneça exatamente um: saleId (venda) OU monthlyChargeId (mensalidade).',
      );
    }
    return this.service.issue(body);
  }

  @Post(':id/cancel')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'edit')
  async cancel(@Param('id') id: string) {
    return this.service.cancel(id);
  }

  @Post('reconcile')
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions('boletos', 'edit')
  async reconcile() {
    return this.service.reconcilePending();
  }

  /**
   * Webhook PIX Banco Inter (CobV).
   * Callback: https://<host>/api/boletos/webhook/inter
   */
  @Post('webhook/inter')
  async webhookInter(@Body() body: any, @Req() req: Request) {
    const cfg = this.integrations.getOne('banco-inter');
    const provided = req.headers['x-webhook-token'] || body?.webhookSecret;
    if (cfg.webhookSecret && provided !== cfg.webhookSecret) {
      return { ok: false, message: 'Token inválido' };
    }

    const txids = new Set<string>();
    const push = (v: unknown) => {
      if (typeof v === 'string' && v.trim()) txids.add(v.trim());
    };
    push(body?.txid);
    push(body?.data?.txid);
    push(body?.cobv?.txid);
    for (const p of body?.pix || body?.data?.pix || []) push(p?.txid);

    if (txids.size === 0) return { ok: true, ignored: true };

    for (const txid of txids) {
      try {
        await this.service.markAsPaid({ nossoNumero: txid });
      } catch (e: any) {
        if (e?.status === 404 || e?.statusCode === 404) continue;
        throw e;
      }
    }
    return { ok: true };
  }

  /**
   * Webhook Cobrança v3 (boleto bancário Inter).
   * Callback: https://<host>/api/boletos/webhook/inter-cobranca
   *
   * Payloads típicos: codigoSolicitacao + situacao RECEBIDO / MARCADO_RECEBIDO.
   */
  @Post('webhook/inter-cobranca')
  async webhookInterCobranca(@Body() body: any, @Req() req: Request) {
    const cfg = this.integrations.getOne('banco-inter');
    const provided = req.headers['x-webhook-token'] || body?.webhookSecret;
    if (cfg.webhookSecret && provided !== cfg.webhookSecret) {
      return { ok: false, message: 'Token inválido' };
    }

    const items = Array.isArray(body) ? body : [body];
    let paid = 0;
    for (const item of items) {
      const cob = item?.cobranca || item?.data?.cobranca || item;
      const codigo =
        cob?.codigoSolicitacao ||
        item?.codigoSolicitacao ||
        item?.data?.codigoSolicitacao;
      const situacao = String(cob?.situacao || item?.situacao || '').toUpperCase();
      const nossoNumero = cob?.boleto?.nossoNumero || item?.boleto?.nossoNumero;

      if (situacao && !['RECEBIDO', 'MARCADO_RECEBIDO'].includes(situacao)) {
        continue;
      }
      if (!codigo && !nossoNumero) continue;

      try {
        await this.service.markAsPaid({
          codigoSolicitacao: codigo,
          nossoNumero,
          paidAmountCents: cob?.valorTotalRecebido
            ? Math.round(Number(cob.valorTotalRecebido) * 100)
            : undefined,
          paidAt: cob?.dataSituacao,
        });
        paid++;
      } catch (e: any) {
        if (e?.status === 404 || e?.statusCode === 404) continue;
        throw e;
      }
    }
    return { ok: true, paid };
  }

  /** Compat: antigo webhook Unimake. */
  @Post('webhook/unimake')
  async webhookLegacyUnimake() {
    return { ok: true, deprecated: true, message: 'Use /api/boletos/webhook/inter' };
  }
}
