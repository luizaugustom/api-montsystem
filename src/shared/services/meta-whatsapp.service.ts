import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import axios, { AxiosInstance } from 'axios';
import * as crypto from 'crypto';
import {
  IntegrationsStorage,
  MetaWhatsappConfig,
} from '../../modules/integrations/integrations-storage';

export interface MetaSendTextPayload {
  phone: string;
  message: string;
}

export interface MetaSendMediaPayload {
  phone: string;
  mediatype: 'image' | 'document' | 'audio' | 'video';
  /** URL pública do arquivo (Meta baixa o link). */
  media: string;
  fileName?: string;
  caption?: string;
}

export interface MetaApiResponse {
  messageId?: string;
  id?: string;
  error?: string;
  response?: any;
}

@Injectable()
export class MetaWhatsappService {
  private readonly logger = new Logger(MetaWhatsappService.name);

  constructor(private storage: IntegrationsStorage) {}

  getConfig(): MetaWhatsappConfig {
    return this.storage.getOne('meta-whatsapp');
  }

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return !!cfg.phoneNumberId && !!cfg.accessToken;
  }

  private requireConfig(): MetaWhatsappConfig {
    const cfg = this.getConfig();
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      throw new BadRequestException(
        'WhatsApp Meta não configurado. Defina Phone Number ID e Access Token em Configurações › Integrações.',
      );
    }
    return cfg;
  }

  private client(): AxiosInstance {
    const cfg = this.requireConfig();
    const version = (cfg.apiVersion || 'v21.0').replace(/^\/*/, '');
    return axios.create({
      baseURL: `https://graph.facebook.com/${version}`,
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });
  }

  /**
   * Envia texto livre (só funciona na janela de 24h do destinatário, ou se a
   * Meta liberar a conversa). Fora da janela use template aprovado no Business Manager.
   */
  async sendText(payload: MetaSendTextPayload): Promise<MetaApiResponse> {
    const cfg = this.requireConfig();
    try {
      const res = await this.client().post<any>(
        `/${cfg.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: payload.phone,
          type: 'text',
          text: { preview_url: false, body: payload.message },
        },
        { validateStatus: () => true },
      );
      return this.mapSendResponse(res.status, res.data);
    } catch (e: any) {
      this.logger.error(`Meta sendText falhou: ${e?.message}`);
      return { error: e?.message || 'Erro' };
    }
  }

  /**
   * Envia template aprovado no Business Manager (abre conversa fora da janela 24h).
   * `bodyParameters` na ordem de {{1}}, {{2}}, … do BODY do template.
   */
  async sendTemplateMessage(opts: {
    phone: string;
    name: string;
    language?: string;
    bodyParameters?: string[];
  }): Promise<MetaApiResponse> {
    const cfg = this.requireConfig();
    const components: Array<Record<string, any>> = [];
    if (opts.bodyParameters && opts.bodyParameters.length > 0) {
      components.push({
        type: 'body',
        parameters: opts.bodyParameters.map((text) => ({
          type: 'text',
          text: String(text ?? '').slice(0, 1024) || '—',
        })),
      });
    }
    try {
      const res = await this.client().post<any>(
        `/${cfg.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: opts.phone,
          type: 'template',
          template: {
            name: opts.name,
            language: { code: opts.language || 'pt_BR' },
            ...(components.length ? { components } : {}),
          },
        },
        { validateStatus: () => true },
      );
      return this.mapSendResponse(res.status, res.data);
    } catch (e: any) {
      this.logger.error(`Meta sendTemplateMessage falhou: ${e?.message}`);
      return { error: e?.message || 'Erro' };
    }
  }

  async sendMedia(payload: MetaSendMediaPayload): Promise<MetaApiResponse> {
    const cfg = this.requireConfig();
    const type = payload.mediatype;
    const mediaBody: Record<string, any> = { link: payload.media };
    if (payload.caption && (type === 'image' || type === 'document' || type === 'video')) {
      mediaBody.caption = payload.caption;
    }
    if (payload.fileName && type === 'document') {
      mediaBody.filename = payload.fileName;
    }
    try {
      const res = await this.client().post<any>(
        `/${cfg.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: payload.phone,
          type,
          [type]: mediaBody,
        },
        { validateStatus: () => true },
      );
      return this.mapSendResponse(res.status, res.data);
    } catch (e: any) {
      this.logger.error(`Meta sendMedia falhou: ${e?.message}`);
      return { error: e?.message || 'Erro' };
    }
  }

  private mapSendResponse(status: number, data: any): MetaApiResponse {
    if (status >= 200 && status < 300) {
      const messageId = data?.messages?.[0]?.id;
      return { messageId, id: messageId, response: data };
    }
    const errMsg =
      data?.error?.message ||
      data?.error?.error_user_msg ||
      `HTTP ${status}`;
    return { error: errMsg, response: data };
  }

  /**
   * Meta Cloud API não tem checagem em lote de números; o anti-ban pula a etapa.
   */
  async checkWhatsappNumbers(
    _phones: string[],
  ): Promise<{ valid: string[]; invalid: string[]; skipped: boolean }> {
    return { valid: [], invalid: [], skipped: true };
  }

  /**
   * Status da linha Cloud API (sem QR). `open` = credenciais ok e Graph respondeu.
   */
  async getInstanceState(): Promise<{ state: string; data?: any }> {
    if (!this.isConfigured()) {
      return { state: 'close', data: { error: 'Não configurado' } };
    }
    const cfg = this.getConfig();
    try {
      const res = await this.client().get<any>(`/${cfg.phoneNumberId}`, {
        params: { fields: 'display_phone_number,verified_name,quality_rating' },
        validateStatus: () => true,
      });
      if (res.status === 401 || res.status === 403) {
        return { state: 'unreachable', data: { error: `HTTP ${res.status}`, body: res.data } };
      }
      if (res.status !== 200) {
        return { state: 'error', data: res.data };
      }
      return { state: 'open', data: res.data };
    } catch (e: any) {
      return { state: 'unreachable', data: { error: e?.message } };
    }
  }

  /**
   * Cloud API não usa QR. Se configurado e saudável, reporta connected.
   */
  async getQr(): Promise<{ connected: boolean; state?: string; base64?: string; data?: any }> {
    const status = await this.getInstanceState();
    if (status.state === 'open') {
      return { connected: true, state: 'open', data: status.data };
    }
    return { connected: false, state: status.state, data: status.data };
  }

  /**
   * Cloud API não tem "logout" de aparelho. Mantido por compatibilidade da UI.
   */
  async logoutInstance(): Promise<{ ok: boolean; data?: any; error?: string }> {
    return {
      ok: false,
      error:
        'A API da Meta não usa desconexão por QR. Remova ou troque o Access Token em Configurações › Integrações.',
    };
  }

  /**
   * Handshake do webhook (GET hub.challenge).
   */
  verifyWebhookChallenge(mode?: string, token?: string, challenge?: string): string | null {
    const cfg = this.getConfig();
    if (mode !== 'subscribe') return null;
    if (!cfg.verifyToken || token !== cfg.verifyToken) return null;
    return challenge ?? null;
  }

  /**
   * Valida `X-Hub-Signature-256` (sha256=...). Sem appSecret, aceita (dev).
   */
  verifyWebhookSignature(rawBody: Buffer | string | undefined, signatureHeader?: string): boolean {
    const cfg = this.getConfig();
    if (!cfg.appSecret) return true;
    if (!signatureHeader || !rawBody) return false;
    const expected =
      'sha256=' +
      crypto.createHmac('sha256', cfg.appSecret).update(rawBody).digest('hex');
    try {
      return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
    } catch {
      return false;
    }
  }

  /**
   * Extrai atualizações de status do payload Cloud API.
   */
  parseStatusUpdates(
    body: any,
  ): Array<{ messageId: string; status: string; errorMessage?: string }> {
    const out: Array<{ messageId: string; status: string; errorMessage?: string }> = [];
    const entries = body?.entry || [];
    for (const entry of entries) {
      for (const change of entry?.changes || []) {
        const value = change?.value;
        for (const st of value?.statuses || []) {
          const messageId = st?.id;
          const status = String(st?.status || '').toLowerCase();
          if (!messageId || !status) continue;
          const errorMessage =
            st?.errors?.[0]?.title || st?.errors?.[0]?.message || undefined;
          out.push({ messageId, status, errorMessage });
        }
      }
    }
    return out;
  }

  /** Normaliza telefone BR para E.164 sem `+` (55 + DDD + número). */
  static normalizePhone(phone: string): string {
    const digits = (phone || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('55') && digits.length >= 12) return digits;
    if (digits.length === 10 || digits.length === 11) return `55${digits}`;
    return digits;
  }
}
