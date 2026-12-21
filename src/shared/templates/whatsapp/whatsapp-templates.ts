/**
 * Templates de mensagens WhatsApp. Substituem placeholders {{chave}} em runtime.
 * Os templates ficam versionados em código para fácil auditoria.
 */

export type WhatsAppTemplateKey =
  | 'boleto_disponivel'
  | 'cobranca_pix_disponivel'
  | 'boleto_vencido'
  | 'boleto_vencimento_hoje'
  | 'fatura_vencida_3_dias'
  | 'aviso_desativacao_5_dias'
  | 'pagamento_confirmado'
  | 'nfse_emitida'
  | 'cobranca_avulsa'
  | 'despesa_vencimento'
  | 'boas_vindas_mensalidade';

/**
 * Mapeamento para template aprovado no Meta Business Manager (Cloud API).
 * Obrigatório para mensagens iniciadas pelo negócio fora da janela de 24h
 * (erro Meta: "Re-engagement message").
 */
export interface WhatsAppMetaTemplateRef {
  /** Nome do template aprovado no WABA (ex.: boas_vindas_mensalidade). */
  name: string;
  /** Código de idioma do template (ex.: pt_BR). */
  language: string;
  /** Ordem das variáveis do BODY ({{1}}, {{2}}, …) — chaves do nosso render. */
  bodyVars: string[];
}

export interface WhatsAppTemplate {
  key: WhatsAppTemplateKey;
  title: string;
  text: string;
  /** Se definido, o envio usa a Cloud API `type=template` em vez de texto livre. */
  meta?: WhatsAppMetaTemplateRef;
}

const META_LANG = process.env.META_WA_TPL_LANG || 'pt_BR';

function metaRef(name: string, bodyVars: string[]): WhatsAppMetaTemplateRef {
  return { name, language: META_LANG, bodyVars };
}

export const WHATSAPP_TEMPLATES: Record<WhatsAppTemplateKey, WhatsAppTemplate> = {
  boleto_disponivel: {
    key: 'boleto_disponivel',
    title: 'Boleto disponível',
    text: `Olá, {{cliente_nome}}! 😊

Sua cobrança de mensalidade (*{{competencia}}*) já está disponível — com carinho e pontualidade, seguimos juntos nessa parceria. 🤝

💰 Valor: R$ {{valor}}
📅 Vencimento: {{vencimento}}
🔢 Linha digitável:
{{linha_digitavel}}

📎 O PDF do boleto segue em anexo neste WhatsApp (e também por e-mail, se cadastrado).

Qualquer dúvida, estamos à disposição!`,
    meta: metaRef('boleto_disponivel', ['cliente_nome', 'competencia', 'valor', 'vencimento', 'linha_digitavel']),
  },
  cobranca_pix_disponivel: {
    key: 'cobranca_pix_disponivel',
    title: 'PIX disponível',
    text: `Olá, {{cliente_nome}}! 😊

Sua cobrança PIX de mensalidade (*{{competencia}}*) já está pronta. Agradecemos a parceria! 🤝

💰 Valor: R$ {{valor}}
📅 Vencimento: {{vencimento}}

PIX Copia e Cola:
{{pix_copia_cola}}

Qualquer dúvida, estamos à disposição!`,
    meta: metaRef('cobranca_pix_disponivel', ['cliente_nome', 'competencia', 'valor', 'vencimento', 'pix_copia_cola']),
  },
  boleto_vencido: {
    key: 'boleto_vencido',
    title: 'Boleto vencido',
    text: `Olá, {{cliente_nome}}. ⚠️

Identificamos que o boleto de *{{competencia}}* está em atraso:

💰 Valor original: R$ {{valor}}
📅 Vencimento: {{vencimento}}
🔢 Linha digitável: {{linha_digitavel}}

Para regularizar, você pode pagar pelo boleto atualizado que enviaremos por email. Caso já tenha pago, por favor desconsidere.

Estamos à disposição!`,
    meta: metaRef('boleto_vencido', ['cliente_nome', 'competencia', 'valor', 'vencimento', 'linha_digitavel']),
  },
  boleto_vencimento_hoje: {
    key: 'boleto_vencimento_hoje',
    title: 'Vencimento hoje',
    text: `Olá, {{cliente_nome}}!

Passando para lembrar que *hoje* é o dia do vencimento da sua mensalidade.

Se já pagou, desconsidere essa mensagem! Qualquer dúvida, estamos à disposição.`,
    meta: metaRef('boleto_vencimento_hoje', ['cliente_nome']),
  },
  fatura_vencida_3_dias: {
    key: 'fatura_vencida_3_dias',
    title: 'Fatura vencida (3 dias)',
    text: `Olá, {{cliente_nome}}!

Passando para lembrar que sua fatura venceu e ainda não identificamos o pagamento.

Para evitar bloqueios no sistema, regularize o quanto antes.

Se já pagou, desconsidere essa mensagem.`,
    meta: metaRef('fatura_vencida_3_dias', ['cliente_nome']),
  },
  aviso_desativacao_5_dias: {
    key: 'aviso_desativacao_5_dias',
    title: 'Aviso de desativação (5 dias em atraso)',
    text: `Olá, {{cliente_nome}}. ⚠️

Identificamos que o boleto da mensalidade *{{competencia}}* está em atraso há 5 dias:

💰 Valor: R$ {{valor}}
📅 Vencimento: {{vencimento}}

Se o pagamento não for regularizado, seu acesso ao sistema será desativado.

Para regularizar, entre em contato ou pague pelo boleto atualizado enviado por email.`,
    meta: metaRef('aviso_desativacao_5_dias', ['cliente_nome', 'competencia', 'valor', 'vencimento']),
  },
  pagamento_confirmado: {
    key: 'pagamento_confirmado',
    title: 'Pagamento confirmado',
    text: `Olá, {{cliente_nome}}! ✅

Recebemos o pagamento da sua mensalidade de *{{competencia}}*:

💰 Valor pago: R$ {{valor_pago}}
📅 Data: {{data_pagamento}}
🧾 NFSe: {{nfse_link}}

O comprovante e a NFSe também foram enviados por email. Obrigado pela pontualidade!`,
    meta: metaRef('pagamento_confirmado', ['cliente_nome', 'competencia', 'valor_pago', 'data_pagamento', 'nfse_link']),
  },
  nfse_emitida: {
    key: 'nfse_emitida',
    title: 'NFSe emitida',
    text: `Olá, {{cliente_nome}}.

Sua Nota Fiscal de Serviços Eletrônica (NFSe) da mensalidade de *{{competencia}}* foi emitida:

🔢 Número: {{nfse_numero}}
🔐 Código verificação: {{nfse_codigo}}
💰 Valor: R$ {{valor}}
📄 PDF: {{nfse_pdf_url}}

O XML e o PDF também estão anexados no email.`,
    meta: metaRef('nfse_emitida', ['cliente_nome', 'competencia', 'nfse_numero', 'nfse_codigo', 'valor', 'nfse_pdf_url']),
  },
  cobranca_avulsa: {
    key: 'cobranca_avulsa',
    title: 'Cobrança avulsa',
    text: `Olá, {{cliente_nome}}.

Segue cobrança referente a *{{descricao}}*:

💰 Valor: R$ {{valor}}
📅 Vencimento: {{vencimento}}
🔢 Linha digitável: {{linha_digitavel}}

Caso já tenha efetuado o pagamento, por favor desconsidere.`,
    meta: metaRef('cobranca_avulsa', ['cliente_nome', 'descricao', 'valor', 'vencimento', 'linha_digitavel']),
  },
  despesa_vencimento: {
    key: 'despesa_vencimento',
    title: 'Lembrete de vencimento (despesa interna)',
    text: `📋 *Lembrete de despesa* — {{dias_restantes}} dia(s) para o vencimento

🏷 Descrição: {{descricao}}
🏢 Fornecedor: {{fornecedor}}
💰 Valor: R$ {{valor}}
📅 Vencimento: {{vencimento}}
🏷 Categoria: {{categoria}}

Não deixe passar da data. Qualquer ajuste, atualize no painel de Despesas do Mont System.`,
    meta: metaRef('despesa_vencimento', ['dias_restantes', 'descricao', 'fornecedor', 'valor', 'vencimento', 'categoria']),
  },
  boas_vindas_mensalidade: {
    key: 'boas_vindas_mensalidade',
    title: 'Boas-vindas (cliente com mensalidade)',
    text: `Olá, {{cliente_nome}}! 👋😊🎉

Seja bem-vindo(a) à *MONT*! 🤝 Agradecemos a parceria e a confiança em nossos sistemas. 😄✨

📄 *Termos de Uso:*
{{link_termos}}

Ao efetuar o pagamento da *primeira mensalidade*, você declara ter lido e *concordado* com os Termos de Uso.

Qualquer dúvida, estamos à disposição! 😊`,
    meta: metaRef(process.env.META_WA_TPL_BOAS_VINDAS || 'boas_vindas_mensalidade', ['cliente_nome', 'link_termos']),
  },
};

export function renderTemplate(key: WhatsAppTemplateKey, vars: Record<string, string | number | null | undefined>): string {
  const tpl = WHATSAPP_TEMPLATES[key];
  if (!tpl) throw new Error(`Template WhatsApp não encontrado: ${key}`);
  return tpl.text.replace(/{{\s*([\w_]+)\s*}}/g, (_, k) => {
    const v = vars[k];
    return v == null ? '' : String(v);
  });
}

export function getMetaTemplateRef(key: WhatsAppTemplateKey): WhatsAppMetaTemplateRef | null {
  return WHATSAPP_TEMPLATES[key]?.meta ?? null;
}

export function isMetaReengagementError(message?: string | null): boolean {
  const m = String(message || '').toLowerCase();
  return (
    m.includes('re-engagement') ||
    m.includes('131047') ||
    m.includes('outside the allowed window') ||
    m.includes('#131047')
  );
}
