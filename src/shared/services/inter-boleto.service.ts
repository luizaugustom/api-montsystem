import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import * as https from 'https';
import {
  IntegrationsStorage,
  BancoInterConfig,
} from '../../modules/integrations/integrations-storage';

export interface InterBoletoEmitirPayload {
  /** Seu número (máx. 15 chars). */
  seuNumero: string;
  valor: number;
  vencimento: string; // YYYY-MM-DD
  pagador: {
    nome: string;
    cpfCnpj: string;
    email?: string;
    cep: string;
    endereco: string;
    bairro?: string;
    cidade: string;
    uf: string;
  };
  descricao?: string;
  /** Dias após vencimento para baixar (0–60). */
  numDiasAgenda?: number;
}

export interface InterBoletoEmitirResponse {
  sucesso: boolean;
  codigoSolicitacao?: string;
  nossoNumero?: string;
  linhaDigitavel?: string;
  codigoBarras?: string;
  situacao?: string;
  mensagem?: string;
  raw?: any;
}

export interface InterBoletoConsultaResponse {
  codigoSolicitacao: string;
  situacao?: string;
  nossoNumero?: string;
  linhaDigitavel?: string;
  codigoBarras?: string;
  valorPago?: number;
  dataPagamento?: string;
  raw?: any;
}

const SCOPES = [
  'boleto-cobranca.write',
  'boleto-cobranca.read',
  'cobv.write',
  'cobv.read',
  'cob.write',
  'cob.read',
  'pix.read',
  'webhook.read',
  'webhook.write',
].join(' ');

function normalizePem(pem: string): string {
  return (pem || '').replace(/\\n/g, '\n');
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

@Injectable()
export class InterBoletoService {
  private readonly logger = new Logger(InterBoletoService.name);
  private cachedToken: { value: string; expiresAt: number } | null = null;

  constructor(private storage: IntegrationsStorage) {}

  getConfig(): BancoInterConfig {
    return this.storage.getOne('banco-inter');
  }

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return !!(
      cfg.clientId &&
      cfg.clientSecret &&
      cfg.certPem &&
      cfg.keyPem &&
      cfg.contaCorrente
    );
  }

  private requireConfig(): BancoInterConfig {
    const cfg = this.getConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new BadRequestException(
        'Banco Inter não configurado. Defina Client ID e Client Secret em Configurações › Integrações.',
      );
    }
    if (!cfg.certPem || !cfg.keyPem) {
      throw new BadRequestException(
        'Certificado mTLS do Inter não configurado (certificado .crt/.pem e chave .key).',
      );
    }
    if (!cfg.contaCorrente) {
      throw new BadRequestException(
        'Conta corrente Inter não configurada (necessária para boleto bancário).',
      );
    }
    return cfg;
  }

  private baseUrl(cfg: BancoInterConfig): string {
    return cfg.ambiente === 'producao'
      ? 'https://cdpj.partners.bancointer.com.br'
      : 'https://cdpj-sandbox.partners.uatinter.co';
  }

  private httpsAgent(cfg: BancoInterConfig): https.Agent {
    return new https.Agent({
      cert: normalizePem(cfg.certPem),
      key: normalizePem(cfg.keyPem),
      rejectUnauthorized: true,
    });
  }

  private async getAccessToken(): Promise<string> {
    const cfg = this.requireConfig();
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt > now + 60_000) {
      return this.cachedToken.value;
    }

    const url = `${this.baseUrl(cfg)}/oauth/v2/token`;
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'client_credentials',
      scope: SCOPES,
    });

    try {
      const res = await axios.post(url, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        httpsAgent: this.httpsAgent(cfg),
        timeout: 30000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
        const msg = res.data?.error_description || res.data?.message || `HTTP ${res.status}`;
        this.logger.error(`Inter OAuth (boleto) falhou: ${msg}`);
        throw new BadRequestException(`Falha ao autenticar no Banco Inter: ${msg}`);
      }
      const expiresIn = Number(res.data.expires_in || 3600) * 1000;
      this.cachedToken = { value: res.data.access_token, expiresAt: now + expiresIn };
      return this.cachedToken.value;
    } catch (e: any) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(`Falha de rede no Banco Inter: ${e?.message || e}`);
    }
  }

  private async client(): Promise<{ http: AxiosInstance; cfg: BancoInterConfig }> {
    const cfg = this.requireConfig();
    const token = await this.getAccessToken();
    const http = axios.create({
      baseURL: `${this.baseUrl(cfg)}/cobranca/v3`,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-conta-corrente': String(cfg.contaCorrente).replace(/\D/g, ''),
      },
      httpsAgent: this.httpsAgent(cfg),
      timeout: 45000,
    });
    return { http, cfg };
  }

  /** Seu número estável a partir de um UUID (máx. 15 chars alfanuméricos). */
  static makeSeuNumero(seed: string): string {
    const base = (seed || 'ms').replace(/[^a-zA-Z0-9]/g, '').slice(0, 15);
    return base.length >= 1 ? base : `ms${Date.now()}`.slice(0, 15);
  }

  async emitirCobranca(payload: InterBoletoEmitirPayload): Promise<InterBoletoEmitirResponse> {
    if (!this.isConfigured()) {
      return { sucesso: false, mensagem: 'Banco Inter (boleto) não configurado — falta conta corrente ou certificado' };
    }

    const { http, cfg } = await this.client();
    const doc = (payload.pagador.cpfCnpj || '').replace(/\D/g, '');
    const isCnpj = doc.length > 11;
    const cep = (payload.pagador.cep || '').replace(/\D/g, '');

    const body: any = {
      seuNumero: payload.seuNumero.slice(0, 15),
      valorNominal: Number(payload.valor.toFixed(2)),
      dataVencimento: payload.vencimento,
      numDiasAgenda: payload.numDiasAgenda ?? 30,
      pagador: {
        cpfCnpj: doc,
        tipoPessoa: isCnpj ? 'JURIDICA' : 'FISICA',
        nome: payload.pagador.nome.slice(0, 100),
        endereco: payload.pagador.endereco.slice(0, 100),
        cidade: payload.pagador.cidade.slice(0, 60),
        uf: payload.pagador.uf.slice(0, 2).toUpperCase(),
        cep,
        ...(payload.pagador.bairro ? { bairro: payload.pagador.bairro.slice(0, 60) } : {}),
        ...(payload.pagador.email ? { email: payload.pagador.email.slice(0, 50) } : {}),
      },
      formasRecebimento: ['BOLETO'],
    };

    if (payload.descricao) {
      body.mensagem = { linha1: payload.descricao.slice(0, 78) };
    }
    if (cfg.multaPercent > 0) {
      body.multa = { codigo: 'PERCENTUAL', taxa: cfg.multaPercent };
    }
    if (cfg.jurosPercent > 0) {
      body.mora = { codigo: 'TAXAMENSAL', taxa: cfg.jurosPercent };
    }

    try {
      const res = await http.post('/cobrancas', body, { validateStatus: () => true });
      if (res.status < 200 || res.status >= 300 || !res.data?.codigoSolicitacao) {
        const msg =
          res.data?.detail ||
          res.data?.title ||
          res.data?.message ||
          JSON.stringify(res.data)?.slice(0, 300) ||
          `HTTP ${res.status}`;
        this.logger.error(`Inter cobranca v3 falhou: ${msg}`);
        return { sucesso: false, mensagem: msg, raw: res.data };
      }

      const codigoSolicitacao = String(res.data.codigoSolicitacao);
      // Emissão assíncrona — poll até ter linha digitável ou falha.
      const detalhe = await this.pollDetalhe(codigoSolicitacao, 6, 1500);
      return {
        sucesso: true,
        codigoSolicitacao,
        nossoNumero: detalhe.nossoNumero,
        linhaDigitavel: detalhe.linhaDigitavel,
        codigoBarras: detalhe.codigoBarras,
        situacao: detalhe.situacao,
        raw: { emit: res.data, detalhe: detalhe.raw },
      };
    } catch (e: any) {
      this.logger.error(`Inter emitir boleto erro: ${e?.message}`);
      return { sucesso: false, mensagem: e?.message || 'Erro' };
    }
  }

  private async pollDetalhe(
    codigoSolicitacao: string,
    attempts: number,
    delayMs: number,
  ): Promise<InterBoletoConsultaResponse> {
    let last: InterBoletoConsultaResponse = { codigoSolicitacao };
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(delayMs);
      last = await this.consultarCobranca(codigoSolicitacao);
      if (last.situacao === 'FALHA_EMISSAO' || last.situacao === 'CANCELADO') return last;
      if (last.linhaDigitavel || last.nossoNumero) return last;
      if (last.situacao && last.situacao !== 'EM_PROCESSAMENTO') return last;
    }
    return last;
  }

  async consultarCobranca(codigoSolicitacao: string): Promise<InterBoletoConsultaResponse> {
    if (!this.isConfigured()) {
      return { codigoSolicitacao, situacao: 'desconhecido' };
    }
    const { http } = await this.client();
    try {
      const res = await http.get(`/cobrancas/${encodeURIComponent(codigoSolicitacao)}`, {
        validateStatus: () => true,
      });
      if (res.status !== 200) {
        return {
          codigoSolicitacao,
          situacao: 'erro',
          raw: res.data,
        };
      }
      const cob = res.data?.cobranca || res.data;
      const bol = res.data?.boleto || cob?.boleto;
      return {
        codigoSolicitacao,
        situacao: cob?.situacao,
        nossoNumero: bol?.nossoNumero,
        linhaDigitavel: bol?.linhaDigitavel,
        codigoBarras: bol?.codigoBarras,
        valorPago: cob?.valorTotalRecebido ? Number(cob.valorTotalRecebido) : undefined,
        dataPagamento: cob?.dataSituacao,
        raw: res.data,
      };
    } catch (e: any) {
      return { codigoSolicitacao, situacao: 'erro', raw: { message: e?.message } };
    }
  }

  async cancelarCobranca(
    codigoSolicitacao: string,
    motivo = 'ACERTOS',
  ): Promise<{ sucesso: boolean; mensagem?: string }> {
    if (!this.isConfigured()) return { sucesso: false, mensagem: 'Não configurado' };
    const { http } = await this.client();
    try {
      const res = await http.post(
        `/cobrancas/${encodeURIComponent(codigoSolicitacao)}/cancelar`,
        { motivoCancelamento: motivo },
        { validateStatus: () => true },
      );
      if (res.status >= 200 && res.status < 300) return { sucesso: true };
      return {
        sucesso: false,
        mensagem: res.data?.detail || res.data?.title || `HTTP ${res.status}`,
      };
    } catch (e: any) {
      return { sucesso: false, mensagem: e?.message || 'Erro' };
    }
  }

  /** Retorna PDF em Buffer (API devolve base64 no JSON). */
  async obterPdf(codigoSolicitacao: string): Promise<Buffer | null> {
    if (!this.isConfigured()) return null;
    const { http } = await this.client();
    try {
      const res = await http.get(`/cobrancas/${encodeURIComponent(codigoSolicitacao)}/pdf`, {
        validateStatus: () => true,
      });
      if (res.status !== 200) {
        this.logger.warn(`Inter PDF ${codigoSolicitacao}: HTTP ${res.status}`);
        return null;
      }
      const b64 = res.data?.pdf;
      if (typeof b64 === 'string' && b64.length > 0) {
        return Buffer.from(b64, 'base64');
      }
      // Alguns ambientes retornam o PDF raw
      if (Buffer.isBuffer(res.data)) return res.data;
      return null;
    } catch (e: any) {
      this.logger.error(`Inter obterPdf: ${e?.message}`);
      return null;
    }
  }
}
