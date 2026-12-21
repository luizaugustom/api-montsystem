import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as fs from 'fs';
import * as path from 'path';
import { BoletosRepository } from './boletos.repository';
import { Boleto, BoletoStatus } from './entities/boleto.entity';
import { InterPixService } from '../../shared/services/inter-pix.service';
import { InterBoletoService } from '../../shared/services/inter-boleto.service';
import { CustomersRepository } from '../customers/customers.repository';
import { MonthlyCharge, MonthlyChargeStatus } from '../monthly-charges/entities/monthly-charge.entity';
import { MonthlyChargesRepository } from '../monthly-charges/monthly-charges.repository';
import { SalesRepository } from '../sales/sales.repository';
import { Sale } from '../sales/entities/sale.entity';
import { ChargePaymentMethod } from '../customers/enums/charge-payment-method';
import { SpacesService } from '../../shared/storage/spaces.service';
import dayjs from 'dayjs';

/**
 * Emissão de cobranças Banco Inter:
 * - PIX CobV quando `customer.paymentMethod === PIX`
 * - Boleto bancário (Cobrança v3) quando `customer.paymentMethod === BOLETO`
 *
 * Tabela/rotas ainda se chamam "boletos" por compatibilidade.
 */
@Injectable()
export class BoletosService {
  private readonly logger = new Logger(BoletosService.name);

  constructor(
    private repo: BoletosRepository,
    private customersRepo: CustomersRepository,
    private monthlyRepo: MonthlyChargesRepository,
    private salesRepo: SalesRepository,
    private interPix: InterPixService,
    private interBoleto: InterBoletoService,
    private events: EventEmitter2,
    private spaces: SpacesService,
  ) {}

  /**
   * Emite cobrança vinculada a exatamente uma origem: `saleId` XOR `monthlyChargeId`.
   * O método (PIX/BOLETO) vem do cliente.
   */
  async issue(opts: {
    saleId?: string;
    monthlyChargeId?: string;
    nossoNumero?: string;
  }): Promise<Boleto> {
    const hasSale = !!opts.saleId;
    const hasCharge = !!opts.monthlyChargeId;
    if (hasSale === hasCharge) {
      throw new BadRequestException(
        'Forneça exatamente um: saleId (venda) OU monthlyChargeId (mensalidade).',
      );
    }

    let customer: any;
    let valorCents: number;
    let vencimento: string;
    let descricao: string;
    let charge: MonthlyCharge | null = null;
    let sale: Sale | null = null;
    let boletoSaleId: string | undefined;
    let boletoChargeId: string | undefined;

    if (opts.saleId) {
      sale = await this.salesRepo.findOne(opts.saleId);
      if (!sale) throw new NotFoundException('Venda não encontrada');
      if (!sale.clientId) {
        throw new BadRequestException('Venda sem cliente vinculado (clientId ausente)');
      }
      customer = await this.customersRepo.findOne(sale.clientId);
      if (!customer) throw new NotFoundException('Cliente da venda não encontrado');
      if (!sale.saleValueCents || sale.saleValueCents <= 0) {
        throw new BadRequestException('Venda com valor zerado');
      }
      valorCents = sale.saleValueCents;
      vencimento =
        sale.nextPaymentDate || sale.saleDate || dayjs().add(7, 'day').format('YYYY-MM-DD');
      descricao = sale.productDescription || `Venda ${sale.id}`;
      boletoSaleId = sale.id;
    } else {
      charge = await this.monthlyRepo.findById(opts.monthlyChargeId!);
      if (!charge) throw new NotFoundException('Mensalidade não encontrada');
      customer = await this.customersRepo.findOne(charge.customerId);
      if (!customer) throw new NotFoundException('Cliente não encontrado');
      valorCents = charge.valorCents;
      vencimento = charge.vencimento;
      descricao = `Mensalidade ${dayjs(charge.competencia).format('MM/YYYY')} - ${customer.name}`;
      boletoChargeId = charge.id;
    }

    if (!customer.cpfOrCnpj) {
      throw new BadRequestException('Cliente sem CPF/CNPJ cadastrado');
    }

    const method: ChargePaymentMethod =
      customer.paymentMethod === ChargePaymentMethod.BOLETO
        ? ChargePaymentMethod.BOLETO
        : ChargePaymentMethod.PIX;

    if (method === ChargePaymentMethod.BOLETO) {
      return this.issueBoletoBancario({
        customer,
        valorCents,
        vencimento,
        descricao,
        charge,
        sale,
        boletoSaleId,
        boletoChargeId,
      });
    }

    return this.issuePix({
      customer,
      valorCents,
      vencimento,
      descricao,
      charge,
      sale,
      boletoSaleId,
      boletoChargeId,
      nossoNumero: opts.nossoNumero,
    });
  }

  private async issuePix(ctx: {
    customer: any;
    valorCents: number;
    vencimento: string;
    descricao: string;
    charge: MonthlyCharge | null;
    sale: Sale | null;
    boletoSaleId?: string;
    boletoChargeId?: string;
    nossoNumero?: string;
  }): Promise<Boleto> {
    const valor = ctx.valorCents / 100;
    // Inter CobV: txid 26–35 chars [a-zA-Z0-9]
    let txid = ctx.nossoNumero
      ? ctx.nossoNumero.replace(/[^a-zA-Z0-9]/g, '').slice(0, 35)
      : InterPixService.makeTxid(ctx.boletoChargeId || ctx.boletoSaleId);
    if (txid.length < 26) txid = txid.padEnd(26, '0');

    const res = await this.interPix.emitirCobranca({
      txid,
      valor,
      vencimento: ctx.vencimento,
      pagador: {
        nome: ctx.customer.name,
        cpfCnpj: ctx.customer.cpfOrCnpj.replace(/\D/g, ''),
        email: ctx.customer.email,
      },
      descricao: ctx.descricao,
      referencia: ctx.boletoChargeId || ctx.boletoSaleId!,
    });

    if (!res.sucesso) {
      this.logger.error(`Inter PIX falhou: ${res.mensagem}`);
      await this.repo.create({
        nossoNumero: res.txid || txid || `ERR-${Date.now()}`,
        banco: '077',
        paymentMethod: ChargePaymentMethod.PIX,
        customerId: ctx.customer.id,
        saleId: ctx.boletoSaleId,
        monthlyChargeId: ctx.boletoChargeId,
        valorCents: ctx.valorCents,
        vencimento: ctx.vencimento,
        status: BoletoStatus.ERROR,
        errorMessage: res.mensagem,
        payloadJson: { provider: 'banco-inter', kind: 'pix-cobv', raw: res.raw },
      });
      throw new BadRequestException(`Erro ao emitir PIX: ${res.mensagem}`);
    }

    const boleto = await this.repo.create({
      nossoNumero: res.txid,
      banco: '077',
      paymentMethod: ChargePaymentMethod.PIX,
      customerId: ctx.customer.id,
      saleId: ctx.boletoSaleId,
      monthlyChargeId: ctx.boletoChargeId,
      valorCents: ctx.valorCents,
      vencimento: ctx.vencimento,
      status: BoletoStatus.ISSUED,
      linhaDigitavel: res.pixCopiaCola,
      codigoBarras: undefined,
      urlPdf: undefined,
      unimakeId: res.location,
      payloadJson: {
        provider: 'banco-inter',
        kind: 'pix-cobv',
        pixCopiaCola: res.pixCopiaCola,
        qrCodeBase64: res.qrCodeBase64,
        location: res.location,
        status: res.status,
        raw: res.raw,
      },
    });

    return this.afterIssued(boleto, ctx.charge, ctx.customer, ctx.sale);
  }

  private async issueBoletoBancario(ctx: {
    customer: any;
    valorCents: number;
    vencimento: string;
    descricao: string;
    charge: MonthlyCharge | null;
    sale: Sale | null;
    boletoSaleId?: string;
    boletoChargeId?: string;
  }): Promise<Boleto> {
    const cep = String(ctx.customer.cep || '').replace(/\D/g, '');
    const street = String(ctx.customer.street || '').trim();
    const city = String(ctx.customer.city || '').trim();
    const uf = String(ctx.customer.state || '').trim();
    if (cep.length !== 8 || !street || !city || uf.length !== 2) {
      throw new BadRequestException(
        'Para emitir boleto, o cliente precisa de CEP, logradouro, cidade e UF cadastrados.',
      );
    }

    const endereco = [street, ctx.customer.number].filter(Boolean).join(', ').slice(0, 100);
    const seuNumero = InterBoletoService.makeSeuNumero(ctx.boletoChargeId || ctx.boletoSaleId || '');
    const valor = ctx.valorCents / 100;

    const res = await this.interBoleto.emitirCobranca({
      seuNumero,
      valor,
      vencimento: ctx.vencimento,
      pagador: {
        nome: ctx.customer.name,
        cpfCnpj: ctx.customer.cpfOrCnpj.replace(/\D/g, ''),
        email: ctx.customer.email,
        cep,
        endereco,
        bairro: ctx.customer.neighborhood,
        cidade: city,
        uf,
      },
      descricao: ctx.descricao,
      numDiasAgenda: 30,
    });

    if (!res.sucesso || !res.codigoSolicitacao) {
      this.logger.error(`Inter boleto falhou: ${res.mensagem}`);
      await this.repo.create({
        nossoNumero: `ERR-${Date.now()}`,
        banco: '077',
        paymentMethod: ChargePaymentMethod.BOLETO,
        customerId: ctx.customer.id,
        saleId: ctx.boletoSaleId,
        monthlyChargeId: ctx.boletoChargeId,
        valorCents: ctx.valorCents,
        vencimento: ctx.vencimento,
        status: BoletoStatus.ERROR,
        errorMessage: res.mensagem,
        payloadJson: { provider: 'banco-inter', kind: 'cobranca-v3', raw: res.raw },
      });
      throw new BadRequestException(`Erro ao emitir boleto: ${res.mensagem}`);
    }

    if (res.situacao === 'FALHA_EMISSAO') {
      throw new BadRequestException('Inter retornou FALHA_EMISSAO ao gerar o boleto');
    }

    const nossoNumero =
      res.nossoNumero ||
      res.codigoSolicitacao.replace(/[^a-zA-Z0-9]/g, '').slice(0, 35) ||
      seuNumero;

    const boleto = await this.repo.create({
      nossoNumero,
      banco: '077',
      paymentMethod: ChargePaymentMethod.BOLETO,
      codigoSolicitacao: res.codigoSolicitacao,
      customerId: ctx.customer.id,
      saleId: ctx.boletoSaleId,
      monthlyChargeId: ctx.boletoChargeId,
      valorCents: ctx.valorCents,
      vencimento: ctx.vencimento,
      status: BoletoStatus.ISSUED,
      linhaDigitavel: res.linhaDigitavel,
      codigoBarras: res.codigoBarras,
      payloadJson: {
        provider: 'banco-inter',
        kind: 'cobranca-v3',
        codigoSolicitacao: res.codigoSolicitacao,
        seuNumero,
        situacao: res.situacao,
        raw: res.raw,
      },
    });

    // Tenta baixar PDF em background (não bloqueia a resposta se falhar).
    try {
      await this.ensureLocalPdf(boleto);
    } catch (e: any) {
      this.logger.warn(`PDF boleto ${boleto.id} ainda indisponível: ${e?.message || e}`);
    }

    return this.afterIssued(boleto, ctx.charge, ctx.customer, ctx.sale);
  }

  private async afterIssued(
    boleto: Boleto,
    charge: MonthlyCharge | null,
    customer: any,
    sale: Sale | null,
  ): Promise<Boleto> {
    if (charge) {
      charge.boletoId = boleto.id;
      charge.status = MonthlyChargeStatus.BOLETO_ISSUED;
      await this.monthlyRepo.save(charge);
    }
    this.events.emit('boleto.issued', { boleto, customer, monthlyCharge: charge, sale });
    return boleto;
  }

  async findAll(opts: Parameters<BoletosRepository['findAll']>[0] = {}) {
    return this.repo.findAll(opts);
  }

  async findOne(id: string) {
    const b = await this.repo.findById(id);
    if (!b) throw new NotFoundException('Cobrança não encontrada');
    return b;
  }

  /**
   * PDF só para boleto bancário. PIX usa QR / copia-e-cola.
   */
  async getPdf(
    id: string,
  ): Promise<{ path?: string; buffer?: Buffer; filename: string } | null> {
    const b = await this.findOne(id);
    if (b.paymentMethod !== ChargePaymentMethod.BOLETO) {
      return null;
    }
    if (b.localPdfPath && fs.existsSync(b.localPdfPath)) {
      return { path: b.localPdfPath, filename: `boleto-${b.nossoNumero}.pdf` };
    }
    await this.ensureLocalPdf(b);
    const refreshed = await this.repo.findById(id);
    if (refreshed?.localPdfPath && fs.existsSync(refreshed.localPdfPath)) {
      return { path: refreshed.localPdfPath, filename: `boleto-${refreshed.nossoNumero}.pdf` };
    }
    return null;
  }

  private async ensureLocalPdf(boleto: Boleto): Promise<void> {
    if (!boleto.codigoSolicitacao) return;
    const buf = await this.interBoleto.obterPdf(boleto.codigoSolicitacao);
    if (!buf) return;
    const dir = path.join(process.cwd(), 'storage', 'boletos');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${boleto.id}.pdf`);
    fs.writeFileSync(filePath, buf);
    boleto.localPdfPath = filePath;
    // URL relativa autenticada (API). Meta WhatsApp exige HTTPS público.
    boleto.urlPdf = `/api/boletos/${boleto.id}/pdf`;
    try {
      const publicUrl = await this.spaces.uploadBuffer(
        buf,
        `boleto-${boleto.nossoNumero || boleto.id}.pdf`,
        'application/pdf',
        'boletos',
      );
      if (publicUrl) {
        boleto.urlPdf = publicUrl;
      }
    } catch (e: any) {
      this.logger.warn(`Upload público do PDF ${boleto.id} falhou: ${e?.message || e}`);
    }
    await this.repo.save(boleto);
  }

  async markAsPaid(opts: {
    boletoId?: string;
    nossoNumero?: string;
    codigoSolicitacao?: string;
    paidAmountCents?: number;
    paidAt?: string;
  }): Promise<Boleto> {
    let boleto: Boleto | null = null;
    if (opts.boletoId) boleto = await this.repo.findById(opts.boletoId);
    if (!boleto && opts.codigoSolicitacao) {
      boleto = await this.repo.findByCodigoSolicitacao(opts.codigoSolicitacao);
    }
    if (!boleto && opts.nossoNumero) boleto = await this.repo.findByNossoNumero(opts.nossoNumero);
    if (!boleto) throw new NotFoundException('Cobrança não encontrada');

    if (boleto.status === BoletoStatus.PAID) {
      this.logger.log(`Cobrança ${boleto.nossoNumero} já estava paga (idempotente)`);
      return boleto;
    }
    if (boleto.status === BoletoStatus.CANCELLED) {
      throw new BadRequestException('Cobrança cancelada não pode ser marcada como paga');
    }

    boleto.status = BoletoStatus.PAID;
    boleto.paidAt = opts.paidAt || new Date().toISOString().slice(0, 10);
    boleto.paidAmountCents = opts.paidAmountCents ?? boleto.valorCents;
    await this.repo.save(boleto);

    this.events.emit('boleto.paid', { boleto });
    return boleto;
  }

  async cancel(id: string): Promise<Boleto> {
    const b = await this.findOne(id);
    if (b.status === BoletoStatus.PAID) {
      throw new BadRequestException('Cobrança já paga não pode ser cancelada');
    }

    if (b.paymentMethod === ChargePaymentMethod.BOLETO && b.codigoSolicitacao) {
      const res = await this.interBoleto.cancelarCobranca(b.codigoSolicitacao);
      if (!res.sucesso) {
        this.logger.warn(`Inter cancelar boleto falhou: ${res.mensagem}`);
      }
    } else {
      const res = await this.interPix.cancelarCobranca(b.nossoNumero);
      if (!res.sucesso) {
        this.logger.warn(`Inter cancelar PIX falhou: ${res.mensagem}`);
      }
    }

    b.status = BoletoStatus.CANCELLED;
    await this.repo.save(b);
    return b;
  }

  async reconcilePending(): Promise<{ checked: number; updated: number }> {
    const pending = await this.repo.findAll({ status: BoletoStatus.ISSUED, limit: 500 });
    let updated = 0;
    for (const b of pending) {
      if (b.paymentMethod === ChargePaymentMethod.BOLETO && b.codigoSolicitacao) {
        const status = await this.interBoleto.consultarCobranca(b.codigoSolicitacao);
        // Atualiza linha digitável se chegou depois
        if (status.linhaDigitavel && !b.linhaDigitavel) {
          b.linhaDigitavel = status.linhaDigitavel;
          b.codigoBarras = status.codigoBarras || b.codigoBarras;
          if (status.nossoNumero) b.nossoNumero = status.nossoNumero;
          await this.repo.save(b);
        }
        if (status.situacao === 'RECEBIDO' || status.situacao === 'MARCADO_RECEBIDO') {
          await this.markAsPaid({
            boletoId: b.id,
            paidAmountCents: status.valorPago
              ? Math.round(status.valorPago * 100)
              : b.valorCents,
            paidAt: status.dataPagamento,
          });
          updated++;
        } else if (status.situacao === 'CANCELADO' || status.situacao === 'EXPIRADO') {
          b.status = BoletoStatus.CANCELLED;
          await this.repo.save(b);
          updated++;
        }
        continue;
      }

      const status = await this.interPix.consultarCobranca(b.nossoNumero);
      if (status.situacao === 'pago') {
        await this.markAsPaid({
          boletoId: b.id,
          paidAmountCents: status.valorPago ? Math.round(status.valorPago * 100) : b.valorCents,
          paidAt: status.dataPagamento,
        });
        updated++;
      } else if (status.situacao === 'cancelado') {
        b.status = BoletoStatus.CANCELLED;
        await this.repo.save(b);
        updated++;
      }
    }
    return { checked: pending.length, updated };
  }
}
