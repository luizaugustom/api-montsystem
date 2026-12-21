import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import * as https from 'https';
import {
  IntegrationsStorage,
  BancoInterConfig,
} from '../../modules/integrations/integrations-storage';

export interface InterPixEmitirPayload {
  /** txid 26–35 chars [a-zA-Z0-9] */
  txid?: string;
  valor: number;
  vencimento: string; // YYYY-MM-DD
  pagador: {
    nome: string;
    cpfCnpj: string;
    email?: string;
  };
  descricao?: string;
  referencia?: string;
}

export interface InterPixEmitirResponse {
  sucesso: boolean;
  txid: string;
  status?: string;
  pixCopiaCola?: string;
  qrCodeBase64?: string;
  location?: string;
  mensagem?: string;
  raw?: any;
}

export interface InterPixConsultaResponse {
  txid: string;
  status?: string;
  situacao?: string;
  valorPago?: number;
  dataPagamento?: string;
  pixCopiaCola?: string;
  raw?: any;
}

const SCOPES = [
  'cobv.write',
  'cobv.read',
  'cob.write',
  'cob.read',
  'pix.read',
  'webhook.read',
  'webhook.write',
  'boleto-cobranca.write',
  'boleto-cobranca.read',
].join(' ');

function normalizePem(pem: string): string {
  return (pem || '').replace(/\\n/g, '\n');
}

@Injectable()
export class InterPixService {
  private readonly logger = new Logger(InterPixService.name);
  private cachedToken: { value: string; expiresAt: number } | null = null;

  constructor(private storage: IntegrationsStorage) {}

  getConfig(): BancoInterConfig {
    return this.storage.getOne('banco-inter');
  }

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return !!(cfg.clientId && cfg.clientSecret && cfg.chavePix && cfg.certPem && cfg.keyPem);
  }

  private requireConfig(): BancoInterConfig {
    const cfg = this.getConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new BadRequestException(
        'Banco Inter não configurado. Defina Client ID e Client Secret em Configurações › Integrações.',
      );
    }
    if (!cfg.chavePix) {
      throw new BadRequestException('Chave PIX do Inter não configurada.');
    }
    if (!cfg.certPem || !cfg.keyPem) {
      throw new BadRequestException(
        'Certificado mTLS do Inter não configurado (certificado .crt/.pem e chave .key).',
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
        this.logger.error(`Inter OAuth falhou: ${msg}`);
        throw new BadRequestException(`Falha ao autenticar no Banco Inter: ${msg}`);
      }
      const expiresIn = Number(res.data.expires_in || 3600) * 1000;
      this.cachedToken = { value: res.data.access_token, expiresAt: now + expiresIn };
      return this.cachedToken.value;
    } catch (e: any) {
      if (e instanceof BadRequestException) throw e;
      this.logger.error(`Inter OAuth erro de rede: ${e?.message}`);
      throw new BadRequestException(`Falha de rede no Banco Inter: ${e?.message || e}`);
    }
  }

  private async client(): Promise<{ http: AxiosInstance; cfg: BancoInterConfig }> {
    const cfg = this.requireConfig();
    const token = await this.getAccessToken();
    const http = axios.create({
      baseURL: `${this.baseUrl(cfg)}/pix/v2`,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      httpsAgent: this.httpsAgent(cfg),
      timeout: 30000,
    });
    return { http, cfg };
  }

  /** Gera txid válido (26–35 alfanumérico). */
  static makeTxid(seed?: string): string {
    const base = `${seed || 'ms'}${Date.now()}${Math.random().toString(36).slice(2)}`.replace(
      /[^a-zA-Z0-9]/g,
      '',
    );
    const clipped = base.slice(0, 35);
    return clipped.length >= 26 ? clipped : clipped.padEnd(26, '0');
  }

  async emitirCobranca(payload: InterPixEmitirPayload): Promise<InterPixEmitirResponse> {
    if (!this.isConfigured()) {
      return {
        sucesso: false,
        txid: payload.txid || InterPixService.makeTxid(),
        mensagem: 'Banco Inter não configurado',
      };
    }

    const { http, cfg } = await this.client();
    const txid = payload.txid || InterPixService.makeTxid(payload.referencia);
    const doc = (payload.pagador.cpfCnpj || '').replace(/\D/g, '');
    const isCnpj = doc.length > 11;
    const valorStr = payload.valor.toFixed(2);

    const body: any = {
      calendario: {
        dataDeVencimento: payload.vencimento,
        validadeAposVencimento: 30,
      },
      devedor: {
        nome: payload.pagador.nome,
        ...(isCnpj ? { cnpj: doc } : { cpf: doc }),
      },
      valor: { original: valorStr },
      chave: cfg.chavePix,
      solicitacaoPagador: (payload.descricao || 'Cobrança Mont System').slice(0, 140),
    };

    if (cfg.multaPercent > 0 || cfg.jurosPercent > 0) {
      // Inter exige valorPerc no padrão \d{1,10}\.\d{2} (ex.: "2.00", não "2").
      const perc = (n: number) => Number(n).toFixed(2);
      body.valor = {
        original: valorStr,
        ...(cfg.multaPercent > 0
          ? { multa: { modalidade: '2', valorPerc: perc(cfg.multaPercent) } }
          : {}),
        ...(cfg.jurosPercent > 0
          ? { juros: { modalidade: '2', valorPerc: perc(cfg.jurosPercent) } }
          : {}),
      };
    }

    try {
      const res = await http.put(`/cobv/${encodeURIComponent(txid)}`, body, {
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) {
        const msg =
          res.data?.detail ||
          res.data?.title ||
          res.data?.mensagem ||
          JSON.stringify(res.data)?.slice(0, 300) ||
          `HTTP ${res.status}`;
        this.logger.error(`Inter cobv falhou (${txid}): ${msg}`);
        return { sucesso: false, txid, mensagem: msg, raw: res.data };
      }

      const pixCopiaCola =
        res.data?.pixCopiaECola || res.data?.brcode || res.data?.pixCopiaCola || undefined;
      const qrCodeBase64 =
        res.data?.loc?.qrcode ||
        res.data?.qrCode ||
        res.data?.imagemQrcode ||
        undefined;

      return {
        sucesso: true,
        txid: res.data?.txid || txid,
        status: res.data?.status,
        pixCopiaCola,
        qrCodeBase64,
        location: res.data?.loc?.location || res.data?.location,
        raw: res.data,
      };
    } catch (e: any) {
      this.logger.error(`Inter emitirCobranca erro: ${e?.message}`);
      return { sucesso: false, txid, mensagem: e?.message || 'Erro' };
    }
  }

  async consultarCobranca(txid: string): Promise<InterPixConsultaResponse> {
    if (!this.isConfigured()) {
      return { txid, situacao: 'desconhecido', status: 'error' };
    }
    const { http } = await this.client();
    try {
      const res = await http.get(`/cobv/${encodeURIComponent(txid)}`, {
        validateStatus: () => true,
      });
      if (res.status !== 200) {
        return { txid, situacao: 'erro', status: String(res.status), raw: res.data };
      }
      const status = String(res.data?.status || '').toUpperCase();
      const pixList = Array.isArray(res.data?.pix) ? res.data.pix : [];
      const paid = status === 'CONCLUIDA' || pixList.length > 0;
      const pagamento = pixList[0];
      return {
        txid,
        status,
        situacao: paid ? 'pago' : status === 'REMOVIDA_PELO_USUARIO' ? 'cancelado' : 'pendente',
        valorPago: pagamento?.valor ? Number(pagamento.valor) : undefined,
        dataPagamento: pagamento?.horario?.slice?.(0, 10),
        pixCopiaCola: res.data?.pixCopiaECola,
        raw: res.data,
      };
    } catch (e: any) {
      return { txid, situacao: 'erro', mensagem: e?.message } as any;
    }
  }

  async cancelarCobranca(txid: string): Promise<{ sucesso: boolean; mensagem?: string }> {
    if (!this.isConfigured()) return { sucesso: false, mensagem: 'Não configurado' };
    const { http } = await this.client();
    try {
      const res = await http.patch(
        `/cobv/${encodeURIComponent(txid)}`,
        { status: 'REMOVIDA_PELO_USUARIO' },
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

  /** Teste leve: OAuth + GET /cobv?inicio&fim (lista). */
  async testConnection(): Promise<{ ok: boolean; message: string; details?: any }> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        message: 'Preencha Client ID, Secret, Chave PIX, certificado e chave privada',
      };
    }
    try {
      await this.getAccessToken();
      const { http } = await this.client();
      const fim = new Date();
      const inicio = new Date(Date.now() - 24 * 3600 * 1000);
      const res = await http.get('/cobv', {
        params: {
          inicio: inicio.toISOString(),
          fim: fim.toISOString(),
        },
        validateStatus: () => true,
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'Token ou certificado sem permissão PIX', details: res.data };
      }
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, message: 'Banco Inter PIX autenticado com sucesso', details: { status: res.status } };
      }
      // Alguns ambientes respondem 400 sem filtros — OAuth já validou mTLS
      if (res.status === 400) {
        return { ok: true, message: 'OAuth Inter OK (lista cobv retornou 400 sem filtros)', details: res.data };
      }
      return { ok: false, message: `Inter respondeu ${res.status}`, details: res.data };
    } catch (e: any) {
      return { ok: false, message: e?.message || 'Erro ao testar Inter' };
    }
  }
}
