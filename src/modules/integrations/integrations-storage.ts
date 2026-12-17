import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { IntegrationSettings } from './entities/integration-settings.entity';

export type IntegrationKey = 'banco-inter' | 'focus-nfe' | 'resend' | 'meta-whatsapp';

/** Banco Inter — PIX CobV (cobrança com vencimento) via API Empresas. */
export interface BancoInterConfig {
  clientId: string;
  clientSecret: string;
  /** Chave PIX de recebimento (EVP/CNPJ/email/telefone). */
  chavePix: string;
  /** Conteúdo PEM do certificado (.crt). */
  certPem: string;
  /** Conteúdo PEM da chave privada (.key). */
  keyPem: string;
  contaCorrente: string;
  ambiente: 'sandbox' | 'producao';
  multaPercent: number;
  jurosPercent: number;
  webhookSecret: string;
}

export interface FocusNfeConfig {
  baseUrl: string;
  token: string;
  ambiente: 'homologacao' | 'producao';
  refPadrao: string;
  automaticoNoPagamento: boolean;
}

export interface ResendConfig {
  apiKey: string;
  from: string;
}

/** WhatsApp Cloud API (Meta). Sem QR — credenciais do Business Manager. */
export interface MetaWhatsappConfig {
  phoneNumberId: string;
  accessToken: string;
  wabaId: string;
  appSecret: string;
  verifyToken: string;
  apiVersion: string;
}

export interface IntegrationsData {
  'banco-inter': BancoInterConfig;
  'focus-nfe': FocusNfeConfig;
  resend: ResendConfig;
  'meta-whatsapp': MetaWhatsappConfig;
}

const DEFAULTS: IntegrationsData = {
  'banco-inter': {
    clientId: process.env.INTER_CLIENT_ID || '',
    clientSecret: process.env.INTER_CLIENT_SECRET || '',
    chavePix: process.env.INTER_CHAVE_PIX || '',
    certPem: process.env.INTER_CERT_PEM || '',
    keyPem: process.env.INTER_KEY_PEM || '',
    contaCorrente: process.env.INTER_CONTA_CORRENTE || '',
    ambiente: (process.env.INTER_AMBIENTE as 'sandbox' | 'producao') || 'sandbox',
    multaPercent: Number(process.env.INTER_MULTA_PERCENT || 2),
    jurosPercent: Number(process.env.INTER_JUROS_PERCENT || 1),
    webhookSecret: process.env.INTER_WEBHOOK_SECRET || '',
  },
  'focus-nfe': {
    // Padrão: NFEMont (API Focus-compatível). Override com FOCUS_NFE_BASE_URL se necessário.
    baseUrl:
      process.env.FOCUS_NFE_BASE_URL ||
      process.env.NFEMONT_URL ||
      'https://nfeapi.montsoftwares.com',
    token: process.env.FOCUS_NFE_TOKEN || process.env.NFEMONT_TOKEN || '',
    ambiente: (process.env.FOCUS_NFE_AMBIENTE as 'homologacao' | 'producao') || 'homologacao',
    refPadrao: process.env.FOCUS_NFE_REF_PADRAO || 'montsystem',
    // Sempre ligada — emissão de NFS-e após pagamento não é opcional.
    automaticoNoPagamento: true,
  },
  resend: {
    apiKey: process.env.RESEND_API_KEY || '',
    from: process.env.RESEND_FROM || 'Mont System <noreply@montsystem.com>',
  },
  'meta-whatsapp': {
    phoneNumberId: process.env.META_WA_PHONE_NUMBER_ID || '',
    accessToken: process.env.META_WA_ACCESS_TOKEN || '',
    wabaId: process.env.META_WA_WABA_ID || '',
    appSecret: process.env.META_WA_APP_SECRET || '',
    verifyToken: process.env.META_WA_VERIFY_TOKEN || '',
    apiVersion: process.env.META_WA_API_VERSION || 'v21.0',
  },
};

/** ID fixo do singleton — alinhado à migration. */
const INTEGRATIONS_SINGLETON_ID = '00000000-0000-0000-0000-000000000002';

/** Campos sensíveis que, se vierem mascarados do front, não devem sobrescrever o valor real. */
const SECRET_FIELDS: Record<IntegrationKey, string[]> = {
  'banco-inter': ['clientSecret', 'certPem', 'keyPem', 'webhookSecret'],
  'focus-nfe': ['token'],
  resend: ['apiKey'],
  'meta-whatsapp': ['accessToken', 'appSecret'],
};

function isMaskedSecret(value: unknown): boolean {
  return typeof value === 'string' && value.includes('****');
}

function mergeIntegration<K extends IntegrationKey>(
  key: K,
  current: IntegrationsData[K],
  incoming: Partial<IntegrationsData[K]> | undefined,
): IntegrationsData[K] {
  if (!incoming) return { ...current };
  const next: any = { ...current, ...incoming };
  for (const field of SECRET_FIELDS[key]) {
    if (isMaskedSecret((incoming as any)[field])) {
      next[field] = (current as any)[field];
    }
  }
  return next;
}

function mergeAll(
  current: IntegrationsData,
  partial: Partial<IntegrationsData>,
): IntegrationsData {
  return {
    'banco-inter': mergeIntegration('banco-inter', current['banco-inter'], partial['banco-inter']),
    'focus-nfe': mergeIntegration('focus-nfe', current['focus-nfe'], partial['focus-nfe']),
    resend: mergeIntegration('resend', current.resend, partial.resend),
    'meta-whatsapp': mergeIntegration(
      'meta-whatsapp',
      current['meta-whatsapp'],
      partial['meta-whatsapp'],
    ),
  };
}

/**
 * Merge defaults (env) + persistido (Postgres).
 * String vazia no banco NÃO sobrescreve default preenchido via env —
 * evita o caso do 1º boot gravar verifyToken="" e bloquear META_WA_VERIFY_TOKEN depois.
 */
function mergePreferFilled<T extends Record<string, any>>(
  defaults: T,
  persisted: Partial<T> | undefined | null,
): T {
  const out: T = { ...defaults };
  if (!persisted) return out;
  for (const key of Object.keys(persisted) as (keyof T)[]) {
    const value = persisted[key];
    if (value === undefined || value === null) continue;
    if (
      typeof value === 'string' &&
      value.trim() === '' &&
      typeof defaults[key] === 'string' &&
      String(defaults[key]).trim() !== ''
    ) {
      continue;
    }
    out[key] = value as T[keyof T];
  }
  return out;
}

function withDefaults(persisted: Partial<IntegrationsData> | null | undefined): IntegrationsData {
  return {
    'banco-inter': mergePreferFilled(DEFAULTS['banco-inter'], persisted?.['banco-inter']),
    'focus-nfe': mergePreferFilled(DEFAULTS['focus-nfe'], persisted?.['focus-nfe']),
    resend: mergePreferFilled(DEFAULTS.resend, persisted?.resend),
    'meta-whatsapp': mergePreferFilled(DEFAULTS['meta-whatsapp'], persisted?.['meta-whatsapp']),
  };
}

@Injectable()
export class IntegrationsStorage implements OnModuleInit {
  private readonly logger = new Logger(IntegrationsStorage.name);
  /** Cache em memória — get/getOne permanecem síncronos para os consumidores. */
  private cache: IntegrationsData = { ...DEFAULTS };

  constructor(
    @InjectRepository(IntegrationSettings)
    private readonly repo: Repository<IntegrationSettings>,
  ) {}

  async onModuleInit() {
    await this.loadFromDb();
  }

  /**
   * Lê a config persistida no Postgres (com fallback legado para arquivo e defaults de env).
   */
  private async loadFromDb(): Promise<void> {
    try {
      let row = await this.repo.findOne({ where: { id: INTEGRATIONS_SINGLETON_ID } });

      // Migração one-shot: se o jsonb estiver vazio e existir integrations.json legado, importa.
      const persistedEmpty =
        !row?.data ||
        (typeof row.data === 'object' && Object.keys(row.data as object).length === 0);

      if (persistedEmpty) {
        const fromFile = this.readLegacyFile();
        if (fromFile) {
          const merged = withDefaults(fromFile);
          await this.persist(merged);
          this.cache = merged;
          this.logger.log('Integrações importadas de storage/config/integrations.json → Postgres');
          return;
        }
      }

      if (!row) {
        const initial = withDefaults(null);
        await this.persist(initial);
        this.cache = initial;
        return;
      }

      this.cache = withDefaults(row.data);
    } catch (e: any) {
      this.logger.warn(`Falha ao carregar integrações do Postgres: ${e?.message || e}`);
      this.cache = withDefaults(this.readLegacyFile());
    }
  }

  private readLegacyFile(): Partial<IntegrationsData> | null {
    try {
      const file = path.join(process.cwd(), 'storage', 'config', 'integrations.json');
      if (!fs.existsSync(file)) return null;
      const raw = fs.readFileSync(file, 'utf8');
      return JSON.parse(raw) as Partial<IntegrationsData>;
    } catch {
      return null;
    }
  }

  private async persist(data: IntegrationsData): Promise<void> {
    await this.repo
      .createQueryBuilder()
      .insert()
      .into(IntegrationSettings)
      .values({ id: INTEGRATIONS_SINGLETON_ID, data })
      .orUpdate(['data'], ['id'])
      .execute();
  }

  get(): IntegrationsData {
    return {
      'banco-inter': { ...this.cache['banco-inter'] },
      'focus-nfe': { ...this.cache['focus-nfe'] },
      resend: { ...this.cache.resend },
      'meta-whatsapp': { ...this.cache['meta-whatsapp'] },
    };
  }

  getOne<K extends IntegrationKey>(key: K): IntegrationsData[K] {
    return { ...this.cache[key] };
  }

  async save(data: Partial<IntegrationsData>): Promise<IntegrationsData> {
    const merged = mergeAll(this.cache, data);
    await this.persist(merged);
    this.cache = merged;
    return this.get();
  }

  /**
   * Mascara campos sensíveis (apiKey, token, clientToken) para retorno ao frontend.
   */
  mask(data: IntegrationsData): IntegrationsData {
    return {
      'banco-inter': {
        ...data['banco-inter'],
        clientSecret: data['banco-inter'].clientSecret
          ? maskKey(data['banco-inter'].clientSecret)
          : '',
        certPem: data['banco-inter'].certPem ? maskKey(data['banco-inter'].certPem) : '',
        keyPem: data['banco-inter'].keyPem ? maskKey(data['banco-inter'].keyPem) : '',
        webhookSecret: data['banco-inter'].webhookSecret
          ? maskKey(data['banco-inter'].webhookSecret)
          : '',
      },
      'focus-nfe': {
        ...data['focus-nfe'],
        token: data['focus-nfe'].token ? maskKey(data['focus-nfe'].token) : '',
      },
      resend: { ...data.resend, apiKey: data.resend.apiKey ? maskKey(data.resend.apiKey) : '' },
      'meta-whatsapp': {
        ...data['meta-whatsapp'],
        accessToken: data['meta-whatsapp'].accessToken
          ? maskKey(data['meta-whatsapp'].accessToken)
          : '',
        appSecret: data['meta-whatsapp'].appSecret
          ? maskKey(data['meta-whatsapp'].appSecret)
          : '',
      },
    };
  }
}

function maskKey(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}
