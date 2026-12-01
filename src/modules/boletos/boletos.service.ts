import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BoletosRepository } from './boletos.repository';
import { Boleto, BoletoStatus } from './entities/boleto.entity';
import { InterPixService } from '../../shared/services/inter-pix.service';
import { CustomersRepository } from '../customers/customers.repository';
import { MonthlyCharge, MonthlyChargeStatus } from '../monthly-charges/entities/monthly-charge.entity';
import { MonthlyChargesRepository } from '../monthly-charges/monthly-charges.repository';
import { SalesRepository } from '../sales/sales.repository';
import { Sale } from '../sales/entities/sale.entity';
import dayjs from 'dayjs';

/**
 * Cobranças PIX (Banco Inter). A tabela/rotas ainda se chamam "boletos" por
 * compatibilidade; a emissão é sempre PIX CobV — não há mais boleto bancário.
 */
@Injectable()
export class BoletosService {
  private readonly logger = new Logger(BoletosService.name);

  constructor(
    private repo: BoletosRepository,
    private customersRepo: CustomersRepository,
    private monthlyRepo: MonthlyChargesRepository,
    private salesRepo: SalesRepository,
    private inter: InterPixService,
    private events: EventEmitter2,
  ) {}

  /**
   * Emite cobrança PIX vinculada a exatamente uma origem: `saleId` XOR `monthlyChargeId`.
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

    const valor = valorCents / 100;
    const txid = opts.nossoNumero
      ? opts.nossoNumero.replace(/[^a-zA-Z0-9]/g, '').slice(0, 35)
      : InterPixService.makeTxid(boletoChargeId || boletoSaleId);

    const res = await this.inter.emitirCobranca({
      txid,
      valor,
      vencimento,
      pagador: {
        nome: customer.name,
        cpfCnpj: customer.cpfOrCnpj.replace(/\D/g, ''),
        email: customer.email,
      },
      descricao,
      referencia: boletoChargeId || boletoSaleId!,
    });

    if (!res.sucesso) {
      this.logger.error(`Inter PIX falhou: ${res.mensagem}`);
      await this.repo.create({
        nossoNumero: res.txid || txid || `ERR-${Date.now()}`,
        banco: '077',
        customerId: customer.id,
        saleId: boletoSaleId,
        monthlyChargeId: boletoChargeId,
        valorCents,
        vencimento,
        status: BoletoStatus.ERROR,
        errorMessage: res.mensagem,
        payloadJson: { provider: 'banco-inter', raw: res.raw },
      });
      throw new BadRequestException(`Erro ao emitir PIX: ${res.mensagem}`);
    }

    const boleto = await this.repo.create({
      nossoNumero: res.txid,
      banco: '077',
      customerId: customer.id,
      saleId: boletoSaleId,
      monthlyChargeId: boletoChargeId,
      valorCents,
      vencimento,
      status: BoletoStatus.ISSUED,
      // Reaproveita linhaDigitavel para o "copia e cola" do PIX.
      linhaDigitavel: res.pixCopiaCola,
      codigoBarras: undefined,
      urlPdf: undefined,
      unimakeId: res.location,
      payloadJson: {
        provider: 'banco-inter',
        pixCopiaCola: res.pixCopiaCola,
        qrCodeBase64: res.qrCodeBase64,
        location: res.location,
        status: res.status,
        raw: res.raw,
      },
    });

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
    if (!b) throw new NotFoundException('Cobrança PIX não encontrada');
    return b;
  }

  /** PDF de boleto não existe mais — PIX usa QR / copia-e-cola. */
  async getPdf(_id: string): Promise<{ path: string; filename: string } | null> {
    return null;
  }

  async markAsPaid(opts: {
    boletoId?: string;
    nossoNumero?: string;
    paidAmountCents?: number;
    paidAt?: string;
  }): Promise<Boleto> {
    let boleto: Boleto | null = null;
    if (opts.boletoId) boleto = await this.repo.findById(opts.boletoId);
    if (!boleto && opts.nossoNumero) boleto = await this.repo.findByNossoNumero(opts.nossoNumero);
    if (!boleto) throw new NotFoundException('Cobrança PIX não encontrada');

    if (boleto.status === BoletoStatus.PAID) {
      this.logger.log(`PIX ${boleto.nossoNumero} já estava pago (idempotente)`);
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
    const res = await this.inter.cancelarCobranca(b.nossoNumero);
    if (!res.sucesso) {
      this.logger.warn(`Inter cancelar PIX falhou: ${res.mensagem}`);
    }
    b.status = BoletoStatus.CANCELLED;
    await this.repo.save(b);
    return b;
  }

  async reconcilePending(): Promise<{ checked: number; updated: number }> {
    const pending = await this.repo.findAll({ status: BoletoStatus.ISSUED, limit: 500 });
    let updated = 0;
    for (const b of pending) {
      const status = await this.inter.consultarCobranca(b.nossoNumero);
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
