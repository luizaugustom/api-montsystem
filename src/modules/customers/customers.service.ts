import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { CustomersRepository } from './customers.repository';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Customer } from './entities/customer.entity';
import {
  buildMonthlyValueHistoryOnChange,
  seedMonthlyValueHistory,
} from './monthly-value-history';
import { isValidCnpj, onlyDigits } from '../../shared/utils/cpf-cnpj';
import { CustomerWelcomeListener } from './listeners/customer-welcome.listener';

export interface CnpjLookupResult {
  cnpj: string;
  name: string;
  tradeName: string | null;
  email: string | null;
  phone: string | null;
  cep: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  situation: string | null;
}

@Injectable()
export class CustomersService {
  constructor(
    private repo: CustomersRepository,
    private events: EventEmitter2,
    private welcome: CustomerWelcomeListener,
  ) {}

  async create(data: Partial<Customer>) {
    const monthlyValueHistory =
      data.monthlyValueHistory ??
      seedMonthlyValueHistory(data.monthlyValue as any, data.acquisitionDate);
    const created = await this.repo.create({ ...data, monthlyValueHistory });
    this.events.emit('customer.created', created);
    return created;
  }

  findAll() {
    return this.repo.findAll();
  }

  findActive() {
    return this.repo.findAllActive();
  }

  findOne(id: string) {
    return this.repo.findOne(id);
  }

  async update(id: string, patch: Partial<Customer>) {
    const existing = await this.repo.findOne(id);
    if (!existing) return this.repo.update(id, patch);

    const nextPatch: Partial<Customer> = { ...patch };
    if (patch.monthlyValue !== undefined) {
      nextPatch.monthlyValueHistory = buildMonthlyValueHistoryOnChange(
        existing,
        patch.monthlyValue as any,
      );
    }

    return this.repo.update(id, nextPatch);
  }

  remove(id: string) {
    return this.repo.remove(id);
  }

  findByMonths(months: string[]) {
    return this.repo.findByNextPaymentMonths(months);
  }

  /** Reenvia WhatsApp de boas-vindas (template Meta). */
  async resendWelcome(id: string) {
    const customer = await this.repo.findOne(id);
    if (!customer) throw new NotFoundException(`Cliente ${id} não encontrado`);
    const result = await this.welcome.sendWelcome(customer);
    if (!result.ok) {
      throw new BadRequestException(result.error || 'Falha ao reenviar boas-vindas');
    }
    return { message: 'Boas-vindas enviadas', customerId: id };
  }

  /**
   * Consulta pública de CNPJ (BrasilAPI) e devolve campos prontos para o
   * cadastro de cliente. Valida dígitos verificadores antes de chamar a API.
   */
  async lookupCnpj(raw: string): Promise<CnpjLookupResult> {
    const cnpj = onlyDigits(raw);
    if (cnpj.length !== 14) {
      throw new BadRequestException('Informe um CNPJ com 14 dígitos.');
    }
    if (!isValidCnpj(cnpj)) {
      throw new BadRequestException(`CNPJ ${cnpj} é inválido (dígito verificador).`);
    }

    const res = await axios.get(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {
      timeout: 15000,
      validateStatus: () => true,
    });

    if (res.status === 404) {
      throw new NotFoundException(`CNPJ ${cnpj} não encontrado na Receita Federal.`);
    }
    if (res.status === 400) {
      const msg =
        (res.data && (res.data.message || res.data.detalhes)) ||
        `CNPJ ${cnpj} inválido.`;
      throw new BadRequestException(String(msg));
    }
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new BadRequestException(
        `Falha ao consultar CNPJ na Receita (HTTP ${res.status}). Tente novamente.`,
      );
    }

    const d = res.data as Record<string, any>;
    const tipo = String(d.descricao_tipo_de_logradouro || '').trim();
    const logradouro = String(d.logradouro || '').trim();
    const street =
      tipo && logradouro
        ? `${tipo} ${logradouro}`.replace(/\s+/g, ' ').trim()
        : logradouro || tipo || null;

    const cepDigits = onlyDigits(d.cep);
    const ddd = onlyDigits(d.ddd_telefone_1);
    const phone = ddd.length >= 10 ? ddd : null;
    const email = d.email ? String(d.email).trim() : null;

    return {
      cnpj,
      name: String(d.razao_social || '').trim() || cnpj,
      tradeName: d.nome_fantasia ? String(d.nome_fantasia).trim() : null,
      email: email || null,
      phone,
      cep: cepDigits.length === 8 ? cepDigits : null,
      street,
      number: d.numero != null && String(d.numero).trim() !== '' ? String(d.numero).trim() : null,
      complement:
        d.complemento != null && String(d.complemento).trim() !== ''
          ? String(d.complemento).trim()
          : null,
      neighborhood: d.bairro ? String(d.bairro).trim() : null,
      city: d.municipio ? String(d.municipio).trim() : null,
      state: d.uf ? String(d.uf).trim().toUpperCase() : null,
      situation: d.descricao_situacao_cadastral
        ? String(d.descricao_situacao_cadastral).trim()
        : null,
    };
  }

  /**
   * Lookup em batch — usado pelo TicketsService para enriquecer listas
   * com `clientName` sem causar N+1 queries. Retorna um Map<id, Customer>.
   */
  async findByIds(ids: string[]): Promise<Map<string, Customer>> {
    const unique = Array.from(new Set((ids || []).filter(Boolean)));
    if (!unique.length) return new Map();
    const all = await this.repo.findAll();
    const byId = new Map<string, Customer>();
    for (const c of all) {
      if (unique.includes(c.id)) byId.set(c.id, c);
    }
    return byId;
  }
}
