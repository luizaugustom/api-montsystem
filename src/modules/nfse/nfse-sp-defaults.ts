/**
 * Defaults fiscais da MONT (Luiz Augusto Monteiro TI LTDA) em São Paulo.
 * Extraídos da DANFSe v2.0 emitida — só mudam cliente, valor e descrição do serviço.
 */
export const NFSE_SP_DEFAULTS = {
  cnpj: '63117232000144',
  municipioIbge: '3550308',
  municipio: 'São Paulo',
  uf: 'SP',
  /** CNAE principal — Consultoria em TI (Dispensada *) */
  cnae: '6204000',
  cnaeLabel: '62.04-0-00 - Consultoria em tecnologia da informação',
  /** Código de Tributação Nacional (cTribNac) — suporte técnico em informática */
  codigoTributacaoNacional: '010701',
  /** Código de serviço municipal Paulistana (5 dígitos — Pref. SP) */
  codigoTributacaoMunicipal: '02675',
  /** NBS */
  nbs: '115013000',
  /** Alíquota ISS aproximada da nota modelo (~2%) */
  issAliquotaPercent: 2,
  issRetido: false,
  /** Texto-base da discriminação (a descrição variável do serviço completa) */
  discriminacaoBase:
    'Suporte técnico em informática, inclusive instalação, configuração e manutenção de programas de computação e bancos de dados.',
  /** IBS (layout v2) — preenchidos no cadastro NFEMont; placeholders seguros para Simples */
  ibsCIndOp: '100301',
  ibsCClassTrib: '000001',
} as const;
