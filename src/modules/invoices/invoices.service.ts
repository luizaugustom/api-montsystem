import { Injectable, NotFoundException, BadRequestException, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InvoicesRepository } from './invoices.repository';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Invoice, InvoiceStatus, InvoiceType } from './entities/invoice.entity';
import { toCents } from '../../shared/utils/currency';
import { SalesRepository } from '../sales/sales.repository';
import { NFeConfigService } from '../nfe/services/nfe-config.service';
import { NFeXmlService } from '../nfe/services/nfe-xml.service';
import { NFeSignatureService } from '../nfe/services/nfe-signature.service';
import { NFeWebServiceService } from '../nfe/services/nfe-webservice.service';
import { FocusNfeService } from '../nfse/services/focus-nfe.service';
import { DanfeService } from '../nfe/services/danfe.service';
import { NFeData } from '../nfe/interfaces/nfe.interface';
import { CustomersService } from '../customers/customers.service';
import { buildCustomerAddress } from '../customers/customer-address';
import { ibgeFromCep } from '../customers/ibge-from-cep';
import { NFSE_SP_DEFAULTS } from '../nfse/nfse-sp-defaults';
import { isValidCpfOrCnpj } from '../../shared/utils/cpf-cnpj';
import { createZip, safeZipName } from '../../shared/utils/zip';
import * as fs from 'fs/promises';
import * as path from 'path';
import { InvoiceItem } from './entities/invoice_item.entity';
import { MonthlyCharge, MonthlyChargeStatus } from '../monthly-charges/entities/monthly-charge.entity';
import dayjs from 'dayjs';

interface CreateInvoiceData {
  number: string;
  series: string;
  type?: InvoiceType;
  issueDate: string;
  dueDate?: string;
  totalValue: number;
  taxValue?: number;
  discountValue?: number;
  /** Tomador (NFSe). Quando presente, sobrescreve os campos clientName/Document/... */
  customerId?: string;
  clientName?: string;
  clientDocument?: string;
  clientEmail?: string;
  clientAddress?: string;
  description: string;
  saleId?: string;
  monthlyChargeId?: string;
  /** NFSe payload (sem prestador — vem da empresa). */
  nfse?: {
    codigoServico?: string;
    descricaoDetalhada?: string;
    aliquotaIss?: number;
    /** Alias enviado pelo front legado. */
    issAliquota?: number;
    issRetido?: boolean;
    issRetencao?: boolean;
    dataPrestacao?: string;
  };
}

interface UpdateInvoiceData {
  status?: InvoiceStatus;
  accessKey?: string;
  protocolNumber?: string;
  sefazResponse?: string;
  rejectionReason?: string;
  xmlFilePath?: string;
  pdfFilePath?: string;
}

export interface IssuedInvoiceResult {
  invoice: Invoice;
  /** ID do registro NfseEntity criado pelo FocusNfeService (quando aplicável). */
  nfseId?: number;
}

@Injectable()
export class InvoicesService {
  constructor(
    private repo: InvoicesRepository,
    private salesRepo: SalesRepository,
    private events: EventEmitter2,
    private nfeConfigService: NFeConfigService,
    private nfeXmlService: NFeXmlService,
    private nfeSignatureService: NFeSignatureService,
    private nfeWebServiceService: NFeWebServiceService,
    private danfeService: DanfeService,
    // NFSe (NFEMont) — prestador vem do token; tomador do cliente
    private focusNfeService: FocusNfeService,
    private customersService: CustomersService,
    // Repository direto do TypeORM para a mensalidade. Injetado aqui (e não
    // via MonthlyChargesRepository) para evitar ciclo de módulos — InvoicesService
    // é consumido por MonthlyChargesService.
    @InjectRepository(MonthlyCharge)
    private monthlyChargesRepo: Repository<MonthlyCharge>,
  ) {}

  async create(data: CreateInvoiceData & { items?: Array<{ codigo: string; descricao: string; ncm: string; cfop: string; unidade: string; quantidade: number; valorUnitario: number; icms?: { origem: string; cst: string; aliquota?: number; valor?: number } }> }) {
    // Recusa explicitamente qualquer tentativa de spoofar prestador via payload
    if ((data as any).nfse?.prestador) {
      throw new BadRequestException(
        'O prestador vem do cadastro da empresa no NFEMont (token) e não pode ser enviado no payload.',
      );
    }

    // NFSe exige cliente selecionado — backend deriva o tomador estruturado
    if (!data.customerId) {
      throw new BadRequestException(
        'Selecione um cliente antes de criar a nota. (Notas fiscais requerem tomador estruturado.)',
      );
    }

    const customer = await this.customersService.findOne(data.customerId);
    if (!customer) {
      throw new NotFoundException(`Cliente com ID ${data.customerId} não encontrado`);
    }
    if (!customer.cpfOrCnpj || !customer.name) {
      throw new BadRequestException(
        'O cliente selecionado precisa ter CPF/CNPJ e nome para emitir NFSe.',
      );
    }

    const number = String(data.number ?? '').trim();
    if (!number || number === 'NaN' || !/^[0-9A-Za-z_-]+$/.test(number)) {
      throw new BadRequestException('Número da nota fiscal inválido.');
    }
    data.number = number;

    // Verificar se já existe nota fiscal com o mesmo número
    const existingInvoice = await this.repo.findByNumber(data.number);
    if (existingInvoice) {
      throw new BadRequestException(`Nota fiscal com número ${data.number} já existe`);
    }

    // Auto-popular saleId a partir de monthlyChargeId se a mensalidade
    // pertence a uma venda. Mantém o vínculo completo (sale + charge) na invoice.
    let saleId = data.saleId;
    if (data.monthlyChargeId) {
      const charge = await this.monthlyChargesRepo.findOne({
        where: { id: data.monthlyChargeId } as any,
        relations: ['customer', 'boleto'],
      });
      if (!charge) {
        throw new NotFoundException(`Mensalidade com ID ${data.monthlyChargeId} não encontrada`);
      }
      if (!saleId && charge.saleId) {
        saleId = charge.saleId;
      }
    }

    // Validar venda se informada
    if (saleId) {
      const sale = await this.salesRepo.findOne(saleId);
      if (!sale) {
        throw new NotFoundException(`Venda com ID ${saleId} não encontrada`);
      }
    }

    // Derivar campos do tomador a partir do cliente (campos denormalizados
    // continuam sendo preenchidos para a tabela/listagem não quebrar)
    const addr = buildCustomerAddress(customer);
    const clientAddress = `${addr.logradouro}, ${addr.numero}${addr.complemento ? ' - ' + addr.complemento : ''} - ${addr.bairro}, ${addr.cidade}/${addr.uf}, CEP ${addr.cep}`;

    // NFSe: linha única é a descrição da invoice
    const totalFromItems = 0;
    const itemsEntities: Partial<InvoiceItem>[] | undefined = undefined;

    // Converter valores para centavos
    const invoiceData: Partial<Invoice> = {
      number: data.number,
      series: data.series,
      type: data.type || InvoiceType.NFSE,
      issueDate: data.issueDate,
      dueDate: data.dueDate,
      totalValueCents: toCents(data.totalValue),
      taxValueCents: data.taxValue ? toCents(data.taxValue) : undefined,
      discountValueCents: data.discountValue ? toCents(data.discountValue) : undefined,
      customerId: customer.id,
      clientName: customer.name,
      clientDocument: customer.cpfOrCnpj,
      clientEmail: customer.email,
      clientAddress,
      description: data.description,
      saleId,
      monthlyChargeId: data.monthlyChargeId,
      status: InvoiceStatus.DRAFT,
      items: itemsEntities as any,
      // Rascunho fiscal NFSe (lido em sendNfse). Evita migration só para isso.
      sefazResponse: data.nfse
        ? JSON.stringify({
            _nfseDraft: {
              codigoServico: data.nfse.codigoServico,
              descricaoDetalhada: data.nfse.descricaoDetalhada,
              aliquotaIss: data.nfse.aliquotaIss ?? data.nfse.issAliquota,
              issRetido: data.nfse.issRetido ?? data.nfse.issRetencao,
              dataPrestacao: data.nfse.dataPrestacao,
            },
          })
        : undefined,
    };

  const created = await this.repo.create(invoiceData);
  const invoice = Array.isArray(created) ? created[0] : created;
  this.events.emit('invoice.created', { invoice });
  return this.transformInvoiceForResponse(invoice);
  }

  async findAll(opts?: { type?: InvoiceType }) {
    let invoices = await this.repo.findAll();
    if (opts?.type) {
      invoices = invoices.filter((i) => i.type === opts.type);
    }
    return this.enrichMany(invoices);
  }

  async findOne(id: string) {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }
    const [enriched] = await this.enrichMany([invoice]);
    return enriched;
  }

  async findBySaleId(saleId: string) {
    return this.enrichMany(await this.repo.findBySaleId(saleId));
  }

  async findByMonthlyChargeId(monthlyChargeId: string) {
    return this.enrichMany(await this.repo.findByMonthlyChargeId(monthlyChargeId));
  }

  async findByStatus(status: InvoiceStatus, opts?: { type?: InvoiceType }) {
    let invoices = await this.repo.findByStatus(status);
    if (opts?.type) {
      invoices = invoices.filter((i) => i.type === opts.type);
    }
    return this.enrichMany(invoices);
  }

  async findByDateRange(startDate: string, endDate: string, opts?: { type?: InvoiceType }) {
    let invoices = await this.repo.findByDateRange(startDate, endDate);
    if (opts?.type) {
      invoices = invoices.filter((i) => i.type === opts.type);
    }
    return this.enrichMany(invoices);
  }

  async updateStatus(id: string, status: InvoiceStatus, additionalData?: UpdateInvoiceData) {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    const updated = await this.repo.updateStatus(id, status, additionalData);

    // Emitir eventos baseados no status
  this.events.emit('invoice.status.changed', { invoice: updated, oldStatus: invoice.status, newStatus: status });

    if (status === InvoiceStatus.AUTHORIZED) {
      this.events.emit('invoice.authorized', { invoice: updated });
    } else if (status === InvoiceStatus.CANCELLED) {
      this.events.emit('invoice.cancelled', { invoice: updated });
    } else if (status === InvoiceStatus.REJECTED) {
      this.events.emit('invoice.rejected', { invoice: updated });
    }

    return this.transformInvoiceForResponse(updated);
  }

  async update(id: string, data: Partial<CreateInvoiceData>) {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    // Converter valores para centavos se fornecidos
    const updateData: Partial<Invoice> = {
      ...data,
      totalValueCents: data.totalValue ? toCents(data.totalValue) : undefined,
      taxValueCents: data.taxValue ? toCents(data.taxValue) : undefined,
      discountValueCents: data.discountValue ? toCents(data.discountValue) : undefined,
    };

    // Remove campos que não existem na entidade
    delete (updateData as any).totalValue;
    delete (updateData as any).taxValue;
    delete (updateData as any).discountValue;

    const updated = await this.repo.update(id, updateData);
    return this.transformInvoiceForResponse(updated);
  }

  async remove(id: string) {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    await this.repo.remove(id);
  this.events.emit('invoice.deleted', { invoice });
    return { message: 'Nota fiscal removida com sucesso' };
  }

  async getStats() {
    return this.repo.getStats();
  }

  /**
   * Gera próximo número de nota fiscal baseado na série.
   * Usa só números 100% numéricos — evita parseInt("NaN") / parseInt("T123") → NaN.
   */
  async generateNextNumber(series: string): Promise<string> {
    const max = await this.repo.findMaxNumericNumberBySeries(series);
    return String((max ?? 0) + 1);
  }

  /**
   * Envia nota fiscal para SEFAZ
   */
  async sendToSefaz(id: string): Promise<Invoice> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    if (invoice.status !== InvoiceStatus.DRAFT && invoice.status !== InvoiceStatus.PENDING) {
      throw new BadRequestException('Nota fiscal deve estar em rascunho ou pendente para envio');
    }

    try {
      // Atualizar status para "enviando"
      await this.updateStatus(id, InvoiceStatus.PENDING);

      // Converter dados da nota fiscal para formato NFe
      const nfeData = this.convertInvoiceToNFeData(invoice);

      // Gerar XML
      const xmlContent = this.nfeXmlService.generateNFeXml(nfeData);

      // Salvar XML
      const xmlPath = await this.saveXmlFile(invoice.id, xmlContent);
      await this.repo.update(id, { xmlFilePath: xmlPath });

      // Enviar para SEFAZ
      const sefazResponse = await this.nfeWebServiceService.sendNFe(xmlContent);

      if (sefazResponse.success) {
        // Atualizar com dados da autorização
        await this.updateStatus(id, InvoiceStatus.AUTHORIZED, {
          accessKey: sefazResponse.accessKey,
          protocolNumber: sefazResponse.protocol,
          sefazResponse: sefazResponse.message
        });

  this.events.emit('invoice.authorized', { invoice: await this.repo.findOne(id) });

        // TODO: Gerar PDF e enviar por email

      } else {
        // Marcar como rejeitada
        await this.updateStatus(id, InvoiceStatus.REJECTED, {
          rejectionReason: sefazResponse.message,
          sefazResponse: JSON.stringify(sefazResponse.errors || [])
        });

  this.events.emit('invoice.rejected', { invoice: await this.repo.findOne(id), reason: sefazResponse.message });
      }

      return this.findOne(id);

    } catch (error: any) {
      await this.updateStatus(id, InvoiceStatus.REJECTED, {
        rejectionReason: `Erro interno: ${error.message}`
      });

      throw new BadRequestException(`Erro ao enviar para SEFAZ: ${error.message}`);
    }
  }

  /**
   * Emite NFSe via NFEMont.
   * - Prestador / fiscais: `GET /v2/empresa` do token (não o cadastro local /empresa).
   * - Tomador: cliente vinculado à invoice (customerId).
   */
  async sendNfse(id: string): Promise<IssuedInvoiceResult> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);

    if (invoice.status !== InvoiceStatus.DRAFT && invoice.status !== InvoiceStatus.PENDING) {
      throw new BadRequestException('Nota fiscal deve estar em rascunho ou pendente para envio');
    }

    if (!invoice.customerId) {
      throw new BadRequestException(
        'Selecione um cliente antes de emitir a NFSe. Notas sem cliente vinculado não podem ser emitidas.',
      );
    }

    // Prestador — sempre do NFEMont (empresa do token)
    const emitente = await this.focusNfeService.getEmpresaEmitente();
    if (!emitente.emite_nfse) {
      throw new BadRequestException(
        'A empresa do token NFEMont não está habilitada para NFS-e. Cadastre-a como empresa de serviço no console.',
      );
    }
    if (!emitente.cnpj) {
      throw new BadRequestException('CNPJ da empresa não retornado pelo NFEMont.');
    }
    if (!emitente.inscricao_municipal) {
      throw new BadRequestException(
        'Inscrição Municipal (CCM) ausente no NFEMont. Complete o cadastro da empresa NFS-e no console.',
      );
    }

    // Tomador — sempre do cliente vinculado
    const customer = await this.customersService.findOne(invoice.customerId);
    if (!customer) {
      throw new NotFoundException(`Cliente vinculado à nota (ID ${invoice.customerId}) não foi encontrado.`);
    }
    const docTomador = String(customer.cpfOrCnpj || '').replace(/\D/g, '');
    if (!isValidCpfOrCnpj(docTomador)) {
      throw new BadRequestException(
        `CPF/CNPJ do cliente "${customer.name}" é inválido (${customer.cpfOrCnpj || 'vazio'}). Corrija o cadastro antes de emitir a NFS-e.`,
      );
    }
    const tomadorEndereco = buildCustomerAddress(customer);
    const ibgeTomador =
      (await ibgeFromCep(tomadorEndereco.cep)) ||
      tomadorEndereco.codigoMunicipio ||
      '';
    if (!ibgeTomador) {
      throw new BadRequestException(
        `Não foi possível resolver o código IBGE do município do tomador (CEP ${tomadorEndereco.cep}). Corrija o endereço do cliente.`,
      );
    }
    tomadorEndereco.codigoMunicipio = ibgeTomador;

    // Atualiza status
    await this.updateStatus(id, InvoiceStatus.PENDING);

    // Defaults fiscais: rascunho da invoice → cadastro NFEMont → fallbacks SP
    let draft: {
      codigoServico?: string;
      descricaoDetalhada?: string;
      aliquotaIss?: number;
      issRetido?: boolean;
      dataPrestacao?: string;
    } = {};
    try {
      const parsed = invoice.sefazResponse ? JSON.parse(invoice.sefazResponse) : null;
      if (parsed?._nfseDraft) draft = parsed._nfseDraft;
    } catch {
      /* ignore */
    }

    const nfseCad = emitente.nfse || {};
    const aliquotaPadrao =
      nfseCad.iss_aliquota_padrao != null
        ? Number(nfseCad.iss_aliquota_padrao) <= 1
          ? Number(nfseCad.iss_aliquota_padrao) * 100
          : Number(nfseCad.iss_aliquota_padrao)
        : NFSE_SP_DEFAULTS.issAliquotaPercent;
    const aliquota = Number(draft.aliquotaIss ?? aliquotaPadrao);
    // Placeholders/códigos fora do CCM da MONT — usa default 06298.
    const invalidos = new Set(['', '001', '1', '00001', '02675', '2675']);
    const codigoCadastro = String(
      nfseCad.codigo_servico_municipal || nfseCad.codigo_tributario_municipio || '',
    ).replace(/\D/g, '');
    const codigoDraft = String(draft.codigoServico || '').replace(/\D/g, '');
    const codigoMunicipal = (
      (!invalidos.has(codigoDraft) ? codigoDraft : '') ||
      (!invalidos.has(codigoCadastro) ? codigoCadastro : '') ||
      NFSE_SP_DEFAULTS.codigoTributacaoMunicipal
    ).padStart(5, '0');
    const dataEmissao =
      (draft.dataPrestacao && /^\d{4}-\d{2}-\d{2}$/.test(draft.dataPrestacao)
        ? draft.dataPrestacao
        : null) ||
      (invoice.issueDate
        ? String(invoice.issueDate).slice(0, 10)
        : new Date().toISOString().slice(0, 10));
    // Discriminação = texto-base fixo + descrição do produto no cadastro do cliente
    const descricaoCliente = String(
      (customer as any).productDescription ||
        draft.descricaoDetalhada ||
        invoice.description ||
        '',
    ).trim();
    if (!descricaoCliente) {
      throw new BadRequestException(
        'Cliente sem "Descrição do produto". Preencha no cadastro do cliente antes de emitir a NFS-e.',
      );
    }
    // Pref. SP: CR/LF na discriminação devem ser '|' (tpDiscriminacao).
    const descricaoServico = `${NFSE_SP_DEFAULTS.discriminacaoBase}|${descricaoCliente}`
      .replace(/\r\n|\r|\n/g, '|')
      .replace(/\s+/g, ' ')
      .trim();

    const focusPayload = {
      data_emissao: dataEmissao,
      prestador: {
        cnpj: String(emitente.cnpj).replace(/\D/g, ''),
        inscricao_municipal: emitente.inscricao_municipal,
        codigo_municipio:
          emitente.endereco?.codigo_municipio || NFSE_SP_DEFAULTS.municipioIbge,
      },
      tomador: {
        cpf_cnpj: (customer.cpfOrCnpj || '').replace(/\D/g, ''),
        razao_social: customer.name,
        email: customer.email,
        endereco: {
          logradouro: tomadorEndereco.logradouro,
          numero: tomadorEndereco.numero,
          complemento: tomadorEndereco.complemento,
          bairro: tomadorEndereco.bairro,
          cep: tomadorEndereco.cep,
          uf: tomadorEndereco.uf,
          codigo_municipio: tomadorEndereco.codigoMunicipio,
          municipio: tomadorEndereco.cidade,
        },
      },
      servico: {
        valor_servicos: invoice.totalValue,
        descricao: descricaoServico,
        aliquota,
        iss_retido: draft.issRetido ?? NFSE_SP_DEFAULTS.issRetido,
        item_lista_servico:
          nfseCad.item_lista_servico_padrao || NFSE_SP_DEFAULTS.codigoTributacaoNacional,
        codigo_tributacao_nacional:
          nfseCad.item_lista_servico_padrao || NFSE_SP_DEFAULTS.codigoTributacaoNacional,
        codigo_tributario_municipio: codigoMunicipal,
        codigo_servico: codigoMunicipal,
        nbs: nfseCad.nbs_padrao || NFSE_SP_DEFAULTS.nbs,
        ibs_c_ind_op: nfseCad.ibs_c_ind_op || NFSE_SP_DEFAULTS.ibsCIndOp,
        ibs_c_class_trib: nfseCad.ibs_c_class_trib || NFSE_SP_DEFAULTS.ibsCClassTrib,
      },
      outras_informacoes: 'Emitido pelo sistema Mont System',
    } as any;

    // invoiceId agora é UUID string (NfseEntity.invoiceId foi migrado para varchar).
    const record = await this.focusNfeService.emitir(focusPayload, { invoiceId: invoice.id });

    if (record.status === 'authorized') {
      await this.updateStatus(id, InvoiceStatus.AUTHORIZED, {
        protocolNumber: record.protocolo,
        sefazResponse: record.response,
      });
      this.events.emit('invoice.authorized', { invoice: await this.repo.findOne(id) });
    } else if (record.status === 'rejected' || record.status === 'error') {
      await this.updateStatus(id, InvoiceStatus.REJECTED, {
        rejectionReason: record.rejectionReason,
        sefazResponse: record.response,
      });
      this.events.emit('invoice.rejected', { invoice: await this.repo.findOne(id), reason: record.rejectionReason });
    } else {
      // processing: deixa em PENDING e avisa o cliente
      this.events.emit('nfse.processing', { invoiceId: id, ref: record.ref });
    }

    const refreshed = await this.findOne(id);
    return { invoice: refreshed, nfseId: record.id };
  }

  /** Carrega registro NFSe pelo id numérico (pós-emissão). */
  async getNfseRecordById(nfseId: number): Promise<any | null> {
    return this.focusNfeService.findById(nfseId);
  }

  /**
   * XML da NFS-e para download (armazenado localmente ou buscado no NFEMont).
   */
  async getNfseXmlDownload(id: string): Promise<{ content: string; filename: string }> {
    const record = await this.getNfseStatus(id);
    if (!record?.ref) {
      throw new BadRequestException('Esta nota ainda não possui emissão NFS-e registrada.');
    }

    let xml = typeof record.xml === 'string' ? record.xml.trim() : '';
    if (!xml || xml.length < 20) {
      const fetched = await this.focusNfeService.downloadXml(record.ref);
      if (fetched) {
        xml = fetched;
        await this.focusNfeService.saveXml(record.ref, fetched);
      }
    }
    if (!xml) {
      throw new NotFoundException('XML da NFS-e indisponível. Tente “Consultar na prefeitura” e baixe de novo.');
    }

    const label = record.nfseNumber || record.ref || id;
    return { content: xml, filename: `nfse-${label}.xml` };
  }

  /**
   * ZIP com os XMLs das notas autorizadas no período.
   * Aceita mês (`YYYY-MM`) ou intervalo `startDate`/`endDate`.
   */
  async exportIssuedXmlZip(opts: {
    month?: string;
    startDate?: string;
    endDate?: string;
    type?: InvoiceType;
  }): Promise<{ buffer: Buffer; filename: string; exported: number; missing: number }> {
    const range = this.resolveExportRange(opts.month, opts.startDate, opts.endDate);
    let invoices = await this.repo.findByDateRange(range.startDate, range.endDate);
    invoices = invoices.filter((inv) => inv.status === InvoiceStatus.AUTHORIZED);
    if (opts.type) {
      invoices = invoices.filter((inv) => inv.type === opts.type);
    }
    if (invoices.length === 0) {
      throw new NotFoundException('Nenhuma nota fiscal emitida neste período.');
    }

    const enriched = await this.enrichMany(invoices);
    const files: Array<{ name: string; data: string }> = [];
    const missing: string[] = [];
    const usedNames = new Set<string>();

    for (const invoice of enriched) {
      const xml = await this.readIssuedXml(invoice as Invoice);
      const number = invoice.nfseNumber || invoice.number || invoice.id;
      const label = invoice.type === InvoiceType.NFSE
        ? `nfse-${number}`
        : `${invoice.type}-${number}`;
      if (!xml) {
        missing.push(`${label} (${invoice.clientName || invoice.id})`);
        continue;
      }
      let filename = `${safeZipName(label)}.xml`;
      if (usedNames.has(filename)) filename = `${safeZipName(label)}-${invoice.id.slice(0, 8)}.xml`;
      usedNames.add(filename);
      files.push({ name: filename, data: xml });
    }

    if (files.length === 0) {
      throw new NotFoundException('Nenhum XML disponível para as notas emitidas neste período.');
    }

    if (missing.length > 0) {
      files.push({
        name: '_nao-exportados.txt',
        data: `Notas sem XML disponível:\n${missing.map((item) => `- ${item}`).join('\n')}\n`,
      });
    }

    const filename = opts.month
      ? `xmls-notas-${opts.month}.zip`
      : `xmls-notas-${range.startDate}_${range.endDate}.zip`;

    return {
      buffer: createZip(files),
      filename,
      exported: files.filter((f) => f.name.endsWith('.xml')).length,
      missing: missing.length,
    };
  }

  private resolveExportRange(month?: string, startDate?: string, endDate?: string) {
    if (month) {
      if (!/^\d{4}-\d{2}$/.test(month)) {
        throw new BadRequestException('Mês deve estar no formato YYYY-MM');
      }
      const start = dayjs(`${month}-01`);
      if (!start.isValid()) throw new BadRequestException('Mês inválido');
      return {
        startDate: start.format('YYYY-MM-DD'),
        endDate: start.endOf('month').format('YYYY-MM-DD'),
      };
    }
    if (!startDate || !endDate) {
      throw new BadRequestException('Selecione o mês ou o período (data inicial e final).');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      throw new BadRequestException('Datas devem estar no formato YYYY-MM-DD');
    }
    if (startDate > endDate) {
      throw new BadRequestException('A data inicial deve ser anterior ou igual à data final.');
    }
    return { startDate, endDate };
  }

  private async readIssuedXml(invoice: Invoice): Promise<string | null> {
    if (invoice.type === InvoiceType.NFSE) {
      try {
        const file = await this.getNfseXmlDownload(invoice.id);
        return file.content;
      } catch {
        return null;
      }
    }

    if (!invoice.xmlFilePath) return null;
    const candidates = [
      invoice.xmlFilePath,
      path.join(process.cwd(), 'storage', 'nfe', 'xml', path.basename(invoice.xmlFilePath)),
      path.join(process.cwd(), 'storage', 'invoices', path.basename(invoice.xmlFilePath)),
    ];
    for (const candidate of candidates) {
      try {
        const content = await fs.readFile(candidate, 'utf8');
        if (content.trim().length >= 20) return content;
      } catch {
        /* tenta o próximo caminho */
      }
    }
    return null;
  }

  /**
   * PDF (ou página de consulta) da NFS-e — proxy autenticado a partir da URL do NFEMont.
   */
  async getNfsePdfDownload(
    id: string,
  ): Promise<{ buffer: Buffer; contentType: string; filename: string; externalUrl?: string }> {
    const record = await this.getNfseStatus(id);
    if (!record?.ref) {
      throw new BadRequestException('Esta nota ainda não possui emissão NFS-e registrada.');
    }
    if (!record.urlPdf || !/^https?:\/\//i.test(record.urlPdf)) {
      throw new NotFoundException('PDF da NFS-e indisponível para esta nota.');
    }

    const downloaded = await this.focusNfeService.downloadPdfFromUrl(record.urlPdf);
    const label = record.nfseNumber || record.ref || id;
    if (!downloaded) {
      // Pref./ADN às vezes só expõem URL pública — devolve marcador para o front abrir.
      return {
        buffer: Buffer.alloc(0),
        contentType: 'text/plain',
        filename: `nfse-${label}.pdf`,
        externalUrl: record.urlPdf,
      };
    }

    const isPdf = /pdf/i.test(downloaded.contentType);
    return {
      buffer: downloaded.buffer,
      contentType: downloaded.contentType,
      filename: `nfse-${label}${isPdf ? '.pdf' : '.html'}`,
      externalUrl: isPdf ? undefined : record.urlPdf,
    };
  }

  /**
   * Retorna o último registro NFSe (Focus) desta nota, ou null.
   * Usado pela UI para "Consultar Status" sem chamar endpoint morto /nfse/consult.
   */
  async getNfseStatus(id: string): Promise<any> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);

    try {
      const list = await this.focusNfeService.listAll({ invoiceId: id });
      const records = Array.isArray(list) ? list : [];
      if (records.length === 0) return null;
      records.sort((a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      return records[0];
    } catch {
      return null;
    }
  }

  /**
   * Consulta o status no NFEMont (prefeitura) e sincroniza o registro local + Invoice.
   */
  async refreshNfseStatus(id: string): Promise<any> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);

    const record = await this.getNfseStatus(id);
    if (!record?.ref) {
      throw new BadRequestException('Esta nota ainda não possui emissão NFS-e registrada.');
    }

    const remote = await this.focusNfeService.consultar(record.ref);
    const updated = await this.getNfseStatus(id);

    if (updated?.status === 'authorized' && invoice.status !== InvoiceStatus.AUTHORIZED) {
      await this.updateStatus(id, InvoiceStatus.AUTHORIZED, {
        protocolNumber: updated.protocolo,
        sefazResponse: updated.response,
      });
    } else if (
      (updated?.status === 'rejected' || updated?.status === 'error') &&
      invoice.status !== InvoiceStatus.REJECTED
    ) {
      await this.updateStatus(id, InvoiceStatus.REJECTED, {
        rejectionReason: updated.rejectionReason || remote?.mensagem,
        sefazResponse: updated.response,
      });
    } else if (updated?.status === 'cancelled' && invoice.status !== InvoiceStatus.CANCELLED) {
      await this.updateStatus(id, InvoiceStatus.CANCELLED, {
        rejectionReason: updated.rejectionReason,
        sefazResponse: updated.response,
      });
    }

    const [enriched] = await this.enrichMany([(await this.repo.findOne(id))!]);
    return { invoice: enriched, nfse: updated, remote };
  }

  /**
   * Consulta status da nota fiscal na SEFAZ
   */
  async consultSefazStatus(id: string): Promise<any> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    if (!invoice.accessKey) {
      throw new BadRequestException('Nota fiscal não possui chave de acesso');
    }

    const response = await this.nfeWebServiceService.consultNFe(invoice.accessKey);

    return {
      invoice: this.transformInvoiceForResponse(invoice),
      sefazStatus: response
    };
  }

  /**
   * Valida campos obrigatórios antes de enviar para SEFAZ
   * Retorna array de mensagens de erro (vazio se tudo OK)
   */
  async validateBeforeSend(id: string): Promise<string[]> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);

    const errors: string[] = [];

    // Campos básicos
    if (!invoice.number) errors.push('Número da nota é obrigatório');
    if (!invoice.series) errors.push('Série é obrigatória');
    if (!invoice.issueDate) errors.push('Data de emissão é obrigatória');
    if (!invoice.clientName) errors.push('Nome do cliente é obrigatório');
    if (!invoice.clientDocument) errors.push('Documento do cliente (CPF/CNPJ) é obrigatório');

    // Valores
    if (!invoice.totalValueCents || invoice.totalValueCents <= 0) errors.push('Valor total deve ser maior que zero');

    // Itens (no mínimo 1)
    // Note: aqui usamos a descrição como proxy para existência de item no modelo atual
    if (!invoice.description || invoice.description.trim().length === 0) errors.push('Descrição/itens da nota são obrigatórios');

    // Certificado/config
    try {
      this.nfeConfigService.validateConfig();
    } catch (err: any) {
      errors.push(`Configuração NFe inválida: ${err.message}`);
    }

    return errors;
  }

  /**
   * Cancela nota fiscal na SEFAZ
   */
  async cancelNFe(id: string, justificativa: string): Promise<Invoice> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    if (invoice.status !== InvoiceStatus.AUTHORIZED) {
      throw new BadRequestException('Apenas notas fiscais autorizadas podem ser canceladas');
    }

    if (!invoice.accessKey || !invoice.protocolNumber) {
      throw new BadRequestException('Nota fiscal não possui chave de acesso ou protocolo');
    }

    try {
      const response = await this.nfeWebServiceService.cancelNFe(
        invoice.accessKey,
        justificativa,
        invoice.protocolNumber
      );

      if (response.success) {
        await this.updateStatus(id, InvoiceStatus.CANCELLED, {
          rejectionReason: justificativa,
          sefazResponse: response.message
        });

  this.events.emit('invoice.cancelled', { invoice: await this.repo.findOne(id), justificativa });
      } else {
        throw new BadRequestException(`Erro no cancelamento: ${response.message}`);
      }

      return this.findOne(id);

    } catch (error: any) {
      throw new BadRequestException(`Erro ao cancelar NFe: ${error.message}`);
    }
  }

  /**
   * Cria uma Invoice (NFSe) a partir de uma venda. Usado tanto pelo endpoint
   * manual `POST /sales/:id/issue-invoice` quanto pelo listener de `sale.paid`.
   *
   * Idempotência: se já existir invoice AUTHORIZED para esta venda, retorna
   * a existente em vez de criar uma nova (evita duplicação em retentativas).
   */
  async createFromSale(saleId: string): Promise<IssuedInvoiceResult> {
    const sale = await this.salesRepo.findOne(saleId);
    if (!sale) throw new NotFoundException(`Venda com ID ${saleId} não encontrada`);

    // Idempotência: invoice já autorizada para esta venda? retorna ela.
    const existing = await this.repo.findBySaleId(saleId);
    const authorized = existing.find((i) => i.status === InvoiceStatus.AUTHORIZED);
    if (authorized) {
      return { invoice: this.transformInvoiceForResponse(authorized) };
    }

    if (!sale.clientId) {
      throw new BadRequestException(
        'Venda sem cliente vinculado (clientId). Vincule um cliente para emitir NFSe.',
      );
    }

    const totalReais = sale.saleValue ?? 0;
    if (totalReais <= 0) {
      throw new BadRequestException(
        'Venda com valor total zerado. Defina saleValue antes de emitir NFSe.',
      );
    }

    const today = new Date().toISOString().slice(0, 10);
    const nextNumber = await this.generateNextNumber('1');
    const customer = await this.customersService.findOne(sale.clientId);

    const invoice = await this.create({
      number: nextNumber,
      series: '1',
      type: InvoiceType.NFSE,
      issueDate: today,
      totalValue: totalReais,
      description: customer?.productDescription || sale.productDescription || 'Venda',
      saleId: sale.id,
      customerId: sale.clientId,
    });

    const result = await this.sendNfse(invoice.id);
    return result;
  }

  /**
   * Cria uma Invoice (NFSe) a partir de uma mensalidade. Usado tanto pelo
   * endpoint manual `POST /monthly-charges/:id/issue-nfse` quanto pelo
   * auto-disparo após pagamento do boleto.
   *
   * Idempotência: se já existir invoice para esta mensalidade, retorna a
   * existente em vez de criar uma nova.
   */
  async createFromMonthlyCharge(chargeId: string): Promise<IssuedInvoiceResult> {
    const charge = await this.monthlyChargesRepo.findOne({
      where: { id: chargeId } as any,
      relations: ['customer', 'boleto'],
    });
    if (!charge) throw new NotFoundException(`Mensalidade com ID ${chargeId} não encontrada`);

    // Idempotência: invoice já existente para esta mensalidade?
    const existing = await this.repo.findByMonthlyChargeId(chargeId);
    if (existing.length > 0) {
      const last = existing[0];
      return { invoice: this.transformInvoiceForResponse(last) };
    }

    if (!charge.customerId) {
      throw new BadRequestException('Mensalidade sem cliente vinculado.');
    }

    const totalReais = charge.valorCents / 100;
    if (totalReais <= 0) {
      throw new BadRequestException('Mensalidade com valor zerado.');
    }

    const competenciaStr = dayjs(charge.competencia).format('MM/YYYY');
    const today = new Date().toISOString().slice(0, 10);
    const nextNumber = await this.generateNextNumber('1');

    const invoice = await this.create({
      number: nextNumber,
      series: '1',
      type: InvoiceType.NFSE,
      issueDate: today,
      totalValue: totalReais,
      description:
        charge.customer?.productDescription || `Mensalidade ${competenciaStr}`,
      monthlyChargeId: charge.id,
      saleId: charge.saleId, // já é o UUID da venda se houver
      customerId: charge.customerId,
    });

    const result = await this.sendNfse(invoice.id);
    // Vincula o NfseEntity.id de volta à mensalidade para manter compatibilidade
    // com o campo `MonthlyCharge.nfseId` que existe desde a migration inicial.
    // Também marca status=NFSE_ISSUED para espelhar o que o caminho antigo fazia.
    if (result.nfseId) {
      charge.nfseId = result.nfseId;
      charge.status = MonthlyChargeStatus.NFSE_ISSUED;
      await this.monthlyChargesRepo.save(charge as any);
    }
    return result;
  }

  /**
   * Converte Invoice para dados de NFeData
   */
  private convertInvoiceToNFeData(invoice: Invoice): NFeData {
    const config = this.nfeConfigService.getConfig();
    const items = (invoice.items && invoice.items.length > 0)
      ? invoice.items.map((it) => ({
          codigo: it.codigo,
          descricao: it.descricao,
          ncm: it.ncm,
          cfop: it.cfop,
          unidade: it.unidade,
          quantidade: Number(it.quantidade),
          valorUnitario: it.valorUnitarioCents / 100,
          valorTotal: it.valorTotalCents / 100,
          icms: it.icmsCst ? { origem: it.icmsOrigem || '0', cst: it.icmsCst, aliquota: it.icmsAliquota || 0, valor: it.icmsValor || 0 } : undefined
        }))
      : [{
          codigo: '001',
          descricao: invoice.description,
          ncm: '84715010', // NCM genérico
          cfop: '5933',
          unidade: 'UN',
          quantidade: 1,
          valorUnitario: invoice.totalValue,
          valorTotal: invoice.totalValue
        }];

    const totalProdutos = items.reduce((sum, it) => sum + it.valorTotal, 0);

    return {
      numero: invoice.number,
      serie: invoice.series,
      dhEmi: new Date(invoice.issueDate),
      dhSaiEnt: invoice.dueDate ? new Date(invoice.dueDate) : undefined,

      destinatario: {
        cpfCnpj: invoice.clientDocument,
        nome: invoice.clientName,
        endereco: this.parseClientAddress(invoice.clientAddress || ''),
        email: invoice.clientEmail || undefined
      },

      items,

      total: {
        valorProdutos: totalProdutos,
        valorFrete: 0,
        valorSeguro: 0,
        valorDesconto: invoice.discountValue || 0,
        valorIcms: 0,
        valorIpi: 0,
        valorPis: 0,
        valorCofins: 0,
        valorNota: totalProdutos - (invoice.discountValue || 0)
      },

      infAdic: 'Nota fiscal emitida pelo sistema Mont System'
    };
  }

  /**
   * Parse básico do endereço do cliente
   */
  private parseClientAddress(address: string) {
    // Implementação básica - em produção, usar um parser mais robusto
    const parts = address.split(',');

    return {
      logradouro: parts[0]?.trim() || 'Não informado',
      numero: parts[1]?.trim() || 'S/N',
      complemento: undefined,
      bairro: parts[2]?.trim() || 'Centro',
      cep: '01234567',
      cidade: parts[3]?.trim() || 'São Paulo',
      codigoMunicipio: '3550308',
      uf: 'SP'
    };
  }

  /**
   * Converte Invoice para dados de RPS/NFSe
   * (mantido para compatibilidade com chamadas legadas internas; o fluxo real usa FocusNfeService)
   */
  private convertInvoiceToRps(invoice: Invoice) {
    return {
      numero: invoice.number,
      serie: invoice.series,
      dataEmissao: invoice.issueDate,
      prestador: {
        cnpj: this.nfeConfigService.getConfig().company.cnpj.replace(/\D/g, ''),
        im: this.nfeConfigService.getConfig().company.ie || '',
      },
      tomador: { cpfCnpj: invoice.clientDocument, nome: invoice.clientName },
      itens: (invoice.items || []).map((it) => ({ descricao: it.descricao, valor: it.valorTotalCents / 100 })),
      valores: { total: invoice.totalValueCents / 100 },
    };
  }

  /**
   * Salva arquivo XML no sistema de arquivos
   */
  private async saveXmlFile(invoiceId: string, xmlContent: string): Promise<string> {
    const storageDir = path.join(process.cwd(), 'storage', 'nfe', 'xml');
    const fileName = `nfe-${invoiceId}.xml`;
    const filePath = path.join(storageDir, fileName);

    // Criar diretório se não existir
    await fs.mkdir(storageDir, { recursive: true });

    // Salvar arquivo
    await fs.writeFile(filePath, xmlContent, 'utf8');

    return fileName; // Retornar apenas o nome do arquivo
  }

  async getOrGenerateDanfe(id: string): Promise<{ fileName: string; absolutePath: string }> {
    const invoice = await this.repo.findOne(id);
    if (!invoice) {
      throw new NotFoundException(`Nota fiscal com ID ${id} não encontrada`);
    }

    const baseDir = path.join(process.cwd(), 'storage', 'nfe', 'pdf');
    await fs.mkdir(baseDir, { recursive: true });

    let fileName = invoice.pdfFilePath;
    if (!fileName) {
      fileName = await this.danfeService.generateDanfe(invoice);
      await this.repo.update(id, { pdfFilePath: fileName } as any);
    }

    const absolutePath = path.join(baseDir, fileName);
    return { fileName, absolutePath };
  }

  /**
   * Transforma Invoice entity para incluir valores calculados na resposta
   */
  private async enrichMany(invoices: Invoice[]) {
    if (!invoices.length) return [];
    const nfseMap = await this.focusNfeService.latestByInvoiceIds(invoices.map((i) => i.id));
    return invoices.map((invoice) => this.transformInvoiceForResponse(invoice, nfseMap.get(invoice.id)));
  }

  private transformInvoiceForResponse(invoice: Invoice, nfse?: any) {
    const base = {
      ...invoice,
      totalValue: invoice.totalValue, // getter da entity
      taxValue: invoice.taxValue, // getter da entity
      discountValue: invoice.discountValue, // getter da entity
    };

    if (!nfse) {
      return {
        ...base,
        nfseId: null,
        nfseRef: null,
        nfseNumber: null,
        nfseStatus: null,
        nfseProtocol: null,
        nfseUrlPdf: null,
        nfseUrlXml: null,
        nfseRejectionReason: null,
      };
    }

    return {
      ...base,
      nfseId: nfse.id ?? null,
      nfseRef: nfse.ref ?? null,
      nfseNumber: nfse.nfseNumber ?? null,
      nfseStatus: nfse.status ?? null,
      nfseProtocol: nfse.protocolo ?? null,
      nfseUrlPdf: nfse.urlPdf ?? null,
      nfseUrlXml: nfse.urlXml ?? null,
      nfseRejectionReason: nfse.rejectionReason ?? null,
      // Compat com campos já tipados no front
      protocolNumber: invoice.protocolNumber || nfse.protocolo || undefined,
    };
  }
}
