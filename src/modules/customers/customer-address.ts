import { Customer } from './entities/customer.entity';

export interface CustomerAddressPayload {
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  cep: string;
  cidade: string;
  uf: string;
  codigoMunicipio: string;
}

/**
 * Monta o payload de endereço no shape esperado por boletos/NFe a partir
 * dos campos estruturados do cliente. Aplica fallbacks para campos vazios.
 * `codigoMunicipio` fica vazio aqui — a emissão NFS-e resolve via CEP (ViaCEP).
 */
export function buildCustomerAddress(c: Customer): CustomerAddressPayload {
  return {
    logradouro: c.street || 'Não informado',
    numero: c.number || 'S/N',
    complemento: c.complement || undefined,
    bairro: c.neighborhood || 'Centro',
    cep: (c.cep || '').replace(/\D/g, '') || '00000000',
    cidade: c.city || 'Não informada',
    uf: (c.state || 'SP').toUpperCase(),
    // Não forçar SP: CEP de outro município + IBGE 3550308 gera rejeição 636 na Pref. SP.
    codigoMunicipio: '',
  };
}