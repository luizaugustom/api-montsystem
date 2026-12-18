import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import axios, { AxiosInstance } from 'axios';
import * as fs from 'fs/promises';
import * as path from 'path';
import { NfseEntity, NfseStatus, NfseProvider } from '../entities/nfse.entity';
import { IntegrationsStorage, FocusNfeConfig } from '../../integrations/integrations-storage';

export interface FocusNfeTomador {
  cpf_cnpj: string;
  razao_social: string;
  email?: string;
  endereco?: {
    logradouro?: string;
    numero?: string;
    complemento?: string;
    bairro?: string;
    cep?: string;
    uf?: string;
    codigo_municipio?: string;
    municipio?: string;
  };
}

export interface FocusNfeServico {
  aliquota: number;
  base_calculo?: number;
  codigo_municipio?: string;
  codigo_tributario_municipio?: string;
  descricao: string;
  iss_retido?: boolean;
  item_lista_servico?: string;
  valor_iss?: number;
  valor_servicos: number;
}

export interface FocusNfePayload {
  ref?: string;
  data_emissao?: string; // YYYY-MM-DD
  data_competencia?: string;
  prestador?: {
    cnpj: string;
    inscricao_municipal?: string;
    codigo_municipio: string;
  };
  tomador: FocusNfeTomador;
  servico: FocusNfeServico;
  optante_simples_nacional?: boolean;
  incentivador_cultural?: boolean;
  outras_informacoes?: string;
}

export interface FocusNfeResponse {
  status: string; // 'processando' | 'autorizado' | 'rejeitado' | 'cancelado' | 'erro'
  ref?: string;
  numero?: string;
  codigo_verificacao?: string;
  data_emissao?: string;
  url?: string; // URL do DANFSe
  url_xml?: string;
  mensagem?: string;
  erros?: Array<{ mensagem?: string; codigo?: string }>;
}

/** Cadastro do emitente no NFEMont (`GET /v2/empresa`). */
export interface NfemontEmpresa {
  cnpj: string;
  razao_social: string;
  nome_fantasia?: string | null;
  inscricao_estadual?: string | null;
  inscricao_municipal?: string | null;
  cnae?: string | null;
  emite_nfse?: boolean;
  regime_tributario?: number;
  nfse?: {
    iss_aliquota_padrao?: number | null;
    item_lista_servico_padrao?: string | null;
    codigo_servico_municipal?: string | null;
    codigo_tributario_municipio?: string | null;
    nbs_padrao?: string | null;
    ibs_c_ind_op?: string | null;
    ibs_c_class_trib?: string | null;
    rps_serie?: string | null;
    rps_proximo_numero?: number | null;
  } | null;
  endereco?: {
    logradouro?: string | null;
    numero?: string | null;
    complemento?: string | null;
    bairro?: string | null;
    codigo_municipio?: string | null;
    municipio?: string | null;
    uf?: string | null;
    cep?: string | null;
    pais?: string | null;
  } | null;
  ambiente?: string;
  ambiente_padrao?: string;
}

@Injectable()
export class FocusNfeService {
  private readonly logger = new Logger(FocusNfeService.name);

  constructor(
    @InjectRepository(NfseEntity)
    private repo: Repository<NfseEntity>,
    private storage: IntegrationsStorage,
  ) {}

  private getConfig(): FocusNfeConfig {
    return this.storage.getOne('focus-nfe');
  }

  private getClient(): AxiosInstance {
    const cfg = this.getConfig();
    if (!cfg.token) {
      throw new BadRequestException(
        'NFS-e (NFEMont) não configurado — defina o token em /integracoes (aba NFS-e).',
      );
    }
    const auth = Buffer.from(`${cfg.token}:`).toString('base64');
    const baseURL = cfg.ambiente === 'producao'
      ? cfg.baseUrl
      : cfg.baseUrl; // mesmo host; ambiente diferencia o certificado
    return axios.create({
      baseURL: baseURL.replace(/\/$/, ''),
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 30000,
    });
  }

  /**
   * Lê o emitente vinculado ao token NFEMont.
   * Fonte de verdade dos dados cadastrais/fiscais da NFS-e (não o /empresa do Mont).
   */
  async getEmpresaEmitente(): Promise<NfemontEmpresa> {
    const client = this.getClient();
    const res = await client.get<NfemontEmpresa>('/v2/empresa', { validateStatus: () => true });
    if (res.status === 401 || res.status === 403) {
      throw new BadRequestException(
        'Token NFEMont inválido — confira em /integracoes (aba NFS-e).',
      );
    }
    if (res.status < 200 || res.status >= 300 || !res.data?.cnpj) {
      throw new BadRequestException(
        `Não foi possível ler a empresa no NFEMont (HTTP ${res.status}).`,
      );
    }
    return res.data;
  }

  /**
   * Emite uma NFSe. Cria registro NfseEntity antes do envio.
   */
  async emitir(payload: FocusNfePayload, opts?: { monthlyChargeId?: string; invoiceId?: string; prestadorCnpj?: string; prestadorIM?: string; prestadorMunicipio?: string }): Promise<NfseEntity> {
    const cfg = this.getConfig();
    if (!cfg.token) {
      throw new BadRequestException(
        'NFS-e (NFEMont) não configurado — defina o token em /integracoes (aba NFS-e).',
      );
    }

    const ref = payload.ref || `${cfg.refPadrao}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // Monta prestador a partir do payload ou dos opts
    const prestador = payload.prestador || {
      cnpj: (opts?.prestadorCnpj || '').replace(/\D/g, ''),
      inscricao_municipal: opts?.prestadorIM,
      codigo_municipio: opts?.prestadorMunicipio || '3550308',
    };

    const finalPayload: any = {
      ...payload,
      ref,
      prestador,
      data_emissao: payload.data_emissao || new Date().toISOString().slice(0, 10),
    };

    // Salva registro inicial (status processing)
    const record = this.repo.create({
      ref,
      provider: NfseProvider.FOCUS_NFE,
      status: NfseStatus.PROCESSING,
      xml: '', // XML só vem após autorização
      payloadJson: finalPayload,
      monthlyChargeId: opts?.monthlyChargeId,
      invoiceId: opts?.invoiceId,
    });
    await this.repo.save(record);

    try {
      const client = this.getClient();
      const res = await client.post<FocusNfeResponse>(`/v2/nfse?ref=${encodeURIComponent(ref)}`, finalPayload, {
        validateStatus: () => true,
      });

      // NFEMont: autorizado=200, processando=202, rejeitado/erro=422 (corpo Focus).
      const body = (res.data || {}) as FocusNfeResponse;
      const isFocusEnvelope =
        typeof body === 'object' &&
        body !== null &&
        (typeof body.status === 'string' || typeof body.mensagem === 'string');

      if ((res.status >= 200 && res.status < 300) || (res.status === 422 && isFocusEnvelope)) {
        const status = this.mapStatus(body.status || (res.status === 422 ? 'rejeitado' : 'erro'));
        record.status = status;
        record.protocolo = body.codigo_verificacao || undefined;
        record.nfseNumber = body.numero || undefined;
        record.urlPdf = body.url || undefined;
        record.urlXml = body.url_xml || `/v2/nfse/${encodeURIComponent(ref)}/xml`;
        record.response = JSON.stringify(body);
        if (status === NfseStatus.AUTHORIZED) {
          try {
            const xml = await this.fetchXmlContent(client, ref, body.url_xml);
            if (xml) record.xml = xml;
          } catch (e: any) {
            this.logger.warn(`Falha ao baixar XML: ${e?.message}`);
          }
        }
        if (status === NfseStatus.REJECTED || status === NfseStatus.ERROR) {
          record.rejectionReason =
            body.mensagem ||
            (body.erros || []).map((e) => e.mensagem).filter(Boolean).join('; ') ||
            `HTTP ${res.status}`;
        }
        await this.repo.save(record);
        return record;
      }

      // Erro HTTP sem envelope Focus
      record.status = NfseStatus.ERROR;
      record.rejectionReason = `HTTP ${res.status}: ${JSON.stringify(res.data)}`;
      record.response = JSON.stringify(res.data);
      await this.repo.save(record);
      return record;
    } catch (e: any) {
      record.status = NfseStatus.ERROR;
      record.rejectionReason = e?.message || 'Erro desconhecido';
      await this.repo.save(record);
      this.logger.error(`Erro Focus NFe: ${e?.message}`);
      return record;
    }
  }

  async consultar(ref: string): Promise<FocusNfeResponse> {
    const client = this.getClient();
    const res = await client.get(`/v2/nfse/${encodeURIComponent(ref)}`, { validateStatus: () => true });
    if (res.status === 200) {
      const body = res.data as FocusNfeResponse;
      // Atualiza registro se encontrado
      const existing = await this.repo.findOne({ where: { ref } as any });
      if (existing) {
        const status = this.mapStatus(body.status);
        existing.status = status;
        existing.protocolo = body.codigo_verificacao || existing.protocolo;
        existing.nfseNumber = body.numero || existing.nfseNumber;
        existing.urlPdf = body.url || existing.urlPdf;
        existing.urlXml = body.url_xml || existing.urlXml || `/v2/nfse/${encodeURIComponent(ref)}/xml`;
        existing.response = JSON.stringify(body);
        if (!existing.xml || existing.xml.length < 20) {
          try {
            const xml = await this.fetchXmlContent(client, ref, body.url_xml);
            if (xml) existing.xml = xml;
          } catch (e: any) {
            this.logger.warn(`Falha ao baixar XML na consulta: ${e?.message}`);
          }
        }
        await this.repo.save(existing);
      }
      return body;
    }
    return { status: 'erro', mensagem: `HTTP ${res.status}`, erros: [res.data] } as any;
  }

  /**
   * Baixa o XML autorizado no NFEMont (`GET /v2/nfse/{ref}/xml` ou `url_xml`).
   */
  async downloadXml(ref: string): Promise<string | null> {
    const client = this.getClient();
    return this.fetchXmlContent(client, ref, null);
  }

  /** Persiste XML no registro local (após fetch sob demanda). */
  async saveXml(ref: string, xml: string): Promise<void> {
    const existing = await this.repo.findOne({ where: { ref } as any });
    if (!existing) return;
    existing.xml = xml;
    if (!existing.urlXml) existing.urlXml = `/v2/nfse/${encodeURIComponent(ref)}/xml`;
    await this.repo.save(existing);
  }

  /**
   * Baixa o PDF (ou HTML da consulta pública) a partir da URL retornada na autorização.
   */
  async downloadPdfFromUrl(url: string): Promise<{ buffer: Buffer; contentType: string } | null> {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try {
      const res = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 30000,
        validateStatus: () => true,
        maxRedirects: 5,
      });
      if (res.status < 200 || res.status >= 300 || !res.data) return null;
      const contentType = String(res.headers['content-type'] || 'application/octet-stream');
      return { buffer: Buffer.from(res.data), contentType };
    } catch (e: any) {
      this.logger.warn(`Falha ao baixar PDF NFSe: ${e?.message}`);
      return null;
    }
  }

  private async fetchXmlContent(
    client: AxiosInstance,
    ref: string,
    urlXml?: string | null,
  ): Promise<string | null> {
    const candidates: string[] = [];
    if (urlXml && /^https?:\/\//i.test(urlXml)) candidates.push(urlXml);
    if (urlXml && urlXml.startsWith('/')) candidates.push(urlXml);
    candidates.push(`/v2/nfse/${encodeURIComponent(ref)}/xml`);

    for (const pathOrUrl of candidates) {
      try {
        const res = await client.get(pathOrUrl, {
          responseType: 'text',
          validateStatus: () => true,
          timeout: 30000,
        });
        if (res.status >= 200 && res.status < 300 && typeof res.data === 'string') {
          const text = res.data.trim();
          if (text.startsWith('<') || text.includes('<?xml')) return text;
        }
      } catch {
        /* tenta próximo */
      }
    }
    return null;
  }

  async cancelar(ref: string, justificativa: string): Promise<FocusNfeResponse> {
    const client = this.getClient();
    const res = await client.delete(`/v2/nfse/${encodeURIComponent(ref)}`, {
      data: { justificativa },
      validateStatus: () => true,
    });
    if (res.status === 200) {
      const body = res.data as FocusNfeResponse;
      const existing = await this.repo.findOne({ where: { ref } as any });
      if (existing) {
        existing.status = this.mapStatus(body.status);
        existing.rejectionReason = justificativa;
        await this.repo.save(existing);
      }
      return body;
    }
    return { status: 'erro', mensagem: `HTTP ${res.status}` } as any;
  }

  async findById(id: number): Promise<NfseEntity | null> {
    return this.repo.findOne({ where: { id } });
  }

  async listAll(opts?: { monthlyChargeId?: string; invoiceId?: string }) {
    const where: any = {};
    if (opts?.monthlyChargeId) where.monthlyChargeId = opts.monthlyChargeId;
    if (opts?.invoiceId) where.invoiceId = opts.invoiceId;
    return this.repo.find({ where, order: { createdAt: 'DESC' } });
  }

  /** Último registro NFSe por invoiceId (mapa invoiceId → NfseEntity). */
  async latestByInvoiceIds(invoiceIds: string[]): Promise<Map<string, NfseEntity>> {
    const map = new Map<string, NfseEntity>();
    const ids = [...new Set(invoiceIds.filter(Boolean))];
    if (ids.length === 0) return map;

    const rows = await this.repo
      .createQueryBuilder('n')
      .where('n.invoiceId IN (:...ids)', { ids })
      .orderBy('n.createdAt', 'DESC')
      .getMany();

    for (const row of rows) {
      if (!row.invoiceId || map.has(row.invoiceId)) continue;
      map.set(row.invoiceId, row);
    }
    return map;
  }

  private mapStatus(s: string): string {
    const normalized = (s || '').toLowerCase();
    if (normalized.includes('autoriz')) return NfseStatus.AUTHORIZED;
    if (normalized.includes('cancel')) return NfseStatus.CANCELLED;
    if (normalized.includes('rejeit')) return NfseStatus.REJECTED;
    if (normalized.includes('erro')) return NfseStatus.ERROR;
    return NfseStatus.PROCESSING;
  }
}
