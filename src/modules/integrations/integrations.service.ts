import { Injectable } from '@nestjs/common';
import axios from 'axios';
import { IntegrationsStorage, IntegrationKey, IntegrationsData } from './integrations-storage';
import { InterPixService } from '../../shared/services/inter-pix.service';

@Injectable()
export class IntegrationsService {
  constructor(
    private storage: IntegrationsStorage,
    private interPix: InterPixService,
  ) {}

  getAll(mask = true) {
    const data = this.storage.get();
    return mask ? this.storage.mask(data) : data;
  }

  getOne(key: IntegrationKey) {
    return this.storage.getOne(key);
  }

  async save(key: IntegrationKey, partial: any): Promise<IntegrationsData> {
    return this.storage.save({ [key]: partial } as Partial<IntegrationsData>);
  }

  /**
   * Testa a conexão com cada provedor.
   */
  async testConnection(key: IntegrationKey): Promise<{ ok: boolean; message: string; details?: any }> {
    const cfg = this.storage.getOne(key);
    try {
      switch (key) {
        case 'banco-inter':
          return await this.testBancoInter();
        case 'focus-nfe':
          return await this.testFocusNfe(cfg as any);
        case 'resend':
          return await this.testResend(cfg as any);
        case 'meta-whatsapp':
          return await this.testMetaWhatsapp(cfg as any);
        default:
          return { ok: false, message: 'Integração desconhecida' };
      }
    } catch (e: any) {
      return { ok: false, message: e?.message || 'Erro ao testar conexão' };
    }
  }

  private async testBancoInter() {
    return this.interPix.testConnection();
  }

  private async testFocusNfe(cfg: { baseUrl: string; token: string; ambiente: string }): Promise<{ ok: boolean; message: string; details?: any }> {
    if (!cfg.token) return { ok: false, message: 'Token não configurado' };
    try {
      // Focus NFe expõe GET /v2/{ref}/{path} para consulta. Chamada mais leve: listar empresa.
      const url = `${cfg.baseUrl.replace(/\/$/, '')}/v2/empresa`;
      const auth = Buffer.from(`${cfg.token}:`).toString('base64');
      const res = await axios.get(url, {
        headers: { Authorization: `Basic ${auth}` },
        timeout: 8000,
        validateStatus: () => true,
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'Token Focus NFe inválido', details: { status: res.status } };
      }
      return { ok: true, message: `Focus NFe respondeu ${res.status}`, details: { status: res.status } };
    } catch (e: any) {
      return { ok: false, message: `Falha de rede: ${e?.message || e}` };
    }
  }

  private async testResend(cfg: { apiKey: string; from: string }): Promise<{ ok: boolean; message: string }> {
    if (!cfg.apiKey) return { ok: false, message: 'API key não configurada' };
    try {
      const res = await axios.get('https://api.resend.com/api-keys', {
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        timeout: 8000,
        validateStatus: () => true,
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'API key Resend inválida' };
      }
      return { ok: true, message: 'API key Resend válida' };
    } catch (e: any) {
      return { ok: false, message: `Falha de rede: ${e?.message || e}` };
    }
  }

  private async testMetaWhatsapp(cfg: {
    phoneNumberId: string;
    accessToken: string;
    apiVersion?: string;
  }): Promise<{ ok: boolean; message: string; details?: any }> {
    if (!cfg.phoneNumberId || !cfg.accessToken) {
      return { ok: false, message: 'Phone Number ID e Access Token são obrigatórios' };
    }
    const version = (cfg.apiVersion || 'v21.0').replace(/^\/*/, '');
    const url = `https://graph.facebook.com/${version}/${cfg.phoneNumberId}`;
    try {
      const res = await axios.get(url, {
        params: { fields: 'display_phone_number,verified_name' },
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        timeout: 8000,
        validateStatus: () => true,
      });
      if (res.status === 200) {
        const name = res.data?.verified_name || res.data?.display_phone_number || '';
        return {
          ok: true,
          message: name ? `Meta WhatsApp OK (${name})` : 'Meta WhatsApp OK',
          details: res.data,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'Access Token inválido ou sem permissão', details: res.data };
      }
      return {
        ok: false,
        message: res.data?.error?.message || `Falha Graph API (status ${res.status})`,
        details: res.data,
      };
    } catch (e: any) {
      return { ok: false, message: `Falha de rede: ${e?.message || e}` };
    }
  }
}
