import { Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards, UploadedFiles, UseInterceptors, BadRequestException } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { Permissions } from '../../shared/decorators/permissions.decorator';
import { InvoicesService } from './invoices.service';
import { Invoice, InvoiceStatus, InvoiceType } from './entities/invoice.entity';
import { z } from 'zod';
import { parseCurrency } from '../../shared/utils/currency';
import { FilesInterceptor } from '@nestjs/platform-express';
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { Response } from 'express';
import { Res } from '@nestjs/common';

/** Itens só fazem sentido em NFe (produto). NFSe é uma linha única de serviço
 *  descrita em `description`/`totalValue`. Mantemos `items` opcional mas sem
 *  validar campos fiscais — qualquer shape vindo do front-end é aceito. */
const InvoiceItemSchema = z.object({}).passthrough();

const CreateInvoiceSchema = z.object({
  number: z.string().min(1, 'Número da nota fiscal é obrigatório'),
  series: z.string().min(1, 'Série da nota fiscal é obrigatória'),
  type: z.nativeEnum(InvoiceType).optional(),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data deve estar no formato YYYY-MM-DD'),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data deve estar no formato YYYY-MM-DD').optional(),
  totalValue: z.preprocess((v) => parseCurrency(v), z.number().min(0, 'Valor total deve ser positivo')),
  taxValue: z.preprocess((v) => parseCurrency(v), z.number().min(0).optional()),
  discountValue: z.preprocess((v) => parseCurrency(v), z.number().min(0).optional()),
  // Campos do cliente passam a ser opcionais no body — backend deriva do `customerId`.
  clientName: z.string().optional(),
  clientDocument: z.string().optional(),
  clientEmail: z.string().email('Email inválido').optional(),
  clientAddress: z.string().optional(),
  description: z.string().min(1, 'Descrição é obrigatória'),
  items: z.array(InvoiceItemSchema).optional(),
  saleId: z.string().uuid('ID da venda deve ser um UUID válido').optional(),
  monthlyChargeId: z.string().uuid('ID da mensalidade deve ser um UUID válido').optional(),
  // Tomador estruturado (NFSe). Obrigatório na prática — service lança 400 se faltar.
  customerId: z.string().uuid('Selecione um cliente').optional(),
  // NFSe não envia prestador (vem da empresa cadastrada). Aceito aqui só pra
  // devolver 400 explícito se algum caller tentar forçar.
  nfse: z.object({
    codigoServico: z.string().optional(),
    descricaoDetalhada: z.string().optional(),
    aliquotaIss: z.number().optional(),
    issAliquota: z.number().optional(),
    issRetido: z.boolean().optional(),
    issRetencao: z.boolean().optional(),
    dataPrestacao: z.string().optional(),
    valores: z.any().optional(),
    prestador: z.any().optional(),
  }).optional(),
});

// Schema para atualização de status
const UpdateStatusSchema = z.object({
  status: z.nativeEnum(InvoiceStatus),
  accessKey: z.string().length(44, 'Chave de acesso deve ter 44 dígitos').optional(),
  protocolNumber: z.string().optional(),
  sefazResponse: z.string().optional(),
  rejectionReason: z.string().optional(),
});

@Controller('invoices')
@UseGuards(AuthGuard, PermissionsGuard)
export class InvoicesController {
  constructor(private invoicesService: InvoicesService) {}

  @Post()
  @UseInterceptors(FilesInterceptor('files'))
  @Permissions('invoices', 'edit')
  async create(@Body() body: any, @UploadedFiles() files: Express.Multer.File[]) {
    const parsed = CreateInvoiceSchema.parse(body);
    
    // Processar arquivos XML/PDF se enviados
    let xmlFilePath: string | undefined;
    let pdfFilePath: string | undefined;
    
    if (files && files.length) {
      const storage = join(process.cwd(), 'storage', 'invoices');
      if (!existsSync(storage)) mkdirSync(storage, { recursive: true });
      
      files.forEach((file) => {
        const fileName = `${parsed.number}-${parsed.series}-${file.originalname}`;
        const filePath = join(storage, fileName);
        writeFileSync(filePath, file.buffer);
        
        if (file.originalname.toLowerCase().includes('.xml')) {
          xmlFilePath = filePath;
        } else if (file.originalname.toLowerCase().includes('.pdf')) {
          pdfFilePath = filePath;
        }
      });
    }

    return this.invoicesService.create({
      ...parsed,
      xmlFilePath,
      pdfFilePath
    } as any);
  }

  @Get()
  @Permissions('invoices', 'view')
  async findAll(
    @Query('status') status?: InvoiceStatus,
    @Query('type') type?: InvoiceType,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('saleId') saleId?: string,
    @Query('monthlyChargeId') monthlyChargeId?: string,
  ) {
    if (saleId) {
      return this.invoicesService.findBySaleId(saleId);
    }

    if (monthlyChargeId) {
      return this.invoicesService.findByMonthlyChargeId(monthlyChargeId);
    }

    let list =
      startDate && endDate
        ? await this.invoicesService.findByDateRange(startDate, endDate, { type })
        : await this.invoicesService.findAll({ type });

    if (status) {
      list = list.filter((inv: any) => inv.status === status);
    }

    return list;
  }

  @Get('stats')
  @Permissions('invoices', 'view')
  getStats() {
    return this.invoicesService.getStats();
  }

  /** ZIP com os XMLs das notas autorizadas no mês ou no período. */
  @Get('nfse/xml-export')
  @Permissions('invoices', 'view')
  async exportIssuedXmls(
    @Res() res: Response,
    @Query('month') month?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('type') type?: InvoiceType,
  ) {
    const file = await this.invoicesService.exportIssuedXmlZip({ month, startDate, endDate, type });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('X-Exported-Count', String(file.exported));
    res.setHeader('X-Missing-Count', String(file.missing));
    return res.send(file.buffer);
  }

  @Get('next-number/:series')
  @Permissions('invoices', 'view')
  async getNextNumber(@Param('series') series: string) {
    const nextNumber = await this.invoicesService.generateNextNumber(series);
    return { series, nextNumber };
  }

  @Get(':id')
  @Permissions('invoices', 'view')
  findOne(@Param('id') id: string) {
    return this.invoicesService.findOne(id);
  }

  @Put(':id')
  @Permissions('invoices', 'edit')
  update(@Param('id') id: string, @Body() body: any) {
    const parsed = CreateInvoiceSchema.partial().parse(body);
    return this.invoicesService.update(id, parsed);
  }

  @Put(':id/status')
  @Permissions('invoices', 'edit')
  updateStatus(@Param('id') id: string, @Body() body: any) {
    const parsed = UpdateStatusSchema.parse(body);
    return this.invoicesService.updateStatus(id, parsed.status, parsed);
  }

  @Delete(':id')
  @Permissions('invoices', 'edit')
  remove(@Param('id') id: string) {
    return this.invoicesService.remove(id);
  }

  // === ENDPOINTS PARA INTEGRAÇÃO SEFAZ ===

  @Post(':id/send-sefaz')
  @Permissions('invoices', 'edit')
  async sendToSefaz(@Param('id') id: string) {
    return this.invoicesService.sendToSefaz(id);
  }

  @Post(':id/send-nfse')
  @Permissions('invoices', 'edit')
  async sendNfse(@Param('id') id: string) {
    return this.invoicesService.sendNfse(id);
  }

  @Get(':id/nfse-status')
  @Permissions('invoices', 'view')
  async nfseStatus(@Param('id') id: string) {
    const record = await this.invoicesService.getNfseStatus(id);
    return record ?? { status: 'unknown', mensagem: 'NFSe ainda não registrada na prefeitura.' };
  }

  @Post(':id/nfse-refresh')
  @Permissions('invoices', 'view')
  async nfseRefresh(@Param('id') id: string) {
    return this.invoicesService.refreshNfseStatus(id);
  }

  @Post(':id/validate-before-send')
  @Permissions('invoices', 'view')
  async validateBeforeSend(@Param('id') id: string) {
    const errors = await this.invoicesService.validateBeforeSend(id);
    return { valid: errors.length === 0, errors };
  }

  @Get(':id/sefaz-status')
  @Permissions('invoices', 'view')
  async consultSefazStatus(@Param('id') id: string) {
    return this.invoicesService.consultSefazStatus(id);
  }

  @Post(':id/cancel')
  @Permissions('invoices', 'edit')
  async cancelNFe(@Param('id') id: string, @Body() body: { justificativa: string }) {
    const justificativa = body.justificativa;
    
    if (!justificativa || justificativa.length < 15) {
      throw new BadRequestException('Justificativa deve ter pelo menos 15 caracteres');
    }

    return this.invoicesService.cancelNFe(id, justificativa);
  }

  @Post(':id/files')
  @UseInterceptors(FilesInterceptor('files', 10))
  @Permissions('invoices', 'edit')
  async uploadFiles(
    @Param('id') id: string,
    @UploadedFiles() files: Express.Multer.File[]
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('Nenhum arquivo enviado');
    }

    const storage = join(process.cwd(), 'storage', 'invoices');
    if (!existsSync(storage)) mkdirSync(storage, { recursive: true });

    let xmlFilePath: string | undefined;
    let pdfFilePath: string | undefined;

    files.forEach((file) => {
      const fileName = `${id}-${Date.now()}-${file.originalname}`;
      const filePath = join(storage, fileName);
      writeFileSync(filePath, file.buffer);

      if (file.originalname.toLowerCase().endsWith('.xml')) {
        xmlFilePath = fileName;
      } else if (file.originalname.toLowerCase().endsWith('.pdf')) {
        pdfFilePath = fileName;
      }
    });

    // Atualizar paths dos arquivos na nota fiscal
    const updateData: any = {};
    if (xmlFilePath) updateData.xmlFilePath = xmlFilePath;
    if (pdfFilePath) updateData.pdfFilePath = pdfFilePath;

    if (Object.keys(updateData).length > 0) {
      await this.invoicesService.update(id, updateData);
    }

    return {
      message: 'Arquivos enviados com sucesso',
      files: {
        xml: xmlFilePath,
        pdf: pdfFilePath
      }
    };
  }

  @Get(':id/danfe')
  @Permissions('invoices', 'view')
  async getDanfe(@Param('id') id: string, @Res() res: Response) {
    const fileInfo = await this.invoicesService.getOrGenerateDanfe(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileInfo.fileName}"`);
    return res.sendFile(fileInfo.absolutePath);
  }

  /** Download XML da NFS-e (proxy autenticado → NFEMont). */
  @Get(':id/nfse/xml')
  @Permissions('invoices', 'view')
  async getNfseXml(@Param('id') id: string, @Res() res: Response) {
    const file = await this.invoicesService.getNfseXmlDownload(id);
    res.setHeader('Content-Type', 'application/xml; charset=UTF-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return res.send(file.content);
  }

  /** Download PDF da NFS-e (proxy autenticado → URL Pref./ADN). */
  @Get(':id/nfse/pdf')
  @Permissions('invoices', 'view')
  async getNfsePdf(@Param('id') id: string, @Res() res: Response) {
    const file = await this.invoicesService.getNfsePdfDownload(id);
    if (file.externalUrl && (!file.buffer || file.buffer.length === 0)) {
      return res.status(409).json({
        message: 'PDF disponível apenas na consulta pública.',
        url: file.externalUrl,
      });
    }
    // Pref./ADN às vezes devolvem HTML: ainda assim entregamos o conteúdo;
    // se não for PDF, o front pode abrir a URL externa.
    if (file.externalUrl && !/pdf/i.test(file.contentType)) {
      return res.status(409).json({
        message: 'A prefeitura não disponibiliza PDF binário; abra a consulta pública.',
        url: file.externalUrl,
      });
    }
    res.setHeader('Content-Type', file.contentType || 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return res.send(file.buffer);
  }
}