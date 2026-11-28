import { INITIAL_PRODUCTS, INITIAL_MOVEMENTS } from '../data/mock';
import { calculateDaysRemaining } from '../utils/rules';

// URLs de integração com fallback direto para as URLs reais da equipe
export const MAKE_WEBHOOK_URL =
  import.meta.env.VITE_MAKE_WEBHOOK_URL;

export const GOOGLE_SHEETS_URL =
  import.meta.env.VITE_GOOGLE_SHEETS_URL;

/**
 * Função central para chamadas ao Webhook unificado do Make.com
 * @param {string} operacao - Nome da operação (ex: "CADASTRAR_LOTE", "ANALISAR_ESTOQUE", etc.)
 * @param {object} dados - Dados da requisição a serem enviados dentro do envelope
 * @param {number} timeoutMs - Timeout em milissegundos (padrão 20 segundos para Gemini)
 */
export async function callMakeWebhook(tipo_operacao, dados = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const payload = {
    tipo_operacao,
    dados,
  };

  try {
    const response = await fetch(MAKE_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`Make Webhook respondeu com HTTP ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = await response.json();
      return { success: true, ...json };
    }

    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      return { success: true, ...parsed };
    } catch {
      return { success: true, message: text };
    }
  } catch (error) {
    clearTimeout(timeoutId);
    console.warn(
      `[FreshFlow API] Falha na operação "${tipo_operacao}" via Make.com. Utilizando fallback local seguro:`,
      error.name === 'AbortError' ? 'Tempo limite de resposta esgotado (20s)' : error.message
    );
    return {
      success: false,
      error: error.message,
      isTimeout: error.name === 'AbortError',
      fallback: true,
    };
  }
}

/**
 * 1. Cadastra novo lote no Google Sheets via Make.com
 */
export async function cadastrarLoteMake(dadosLote) {
  return await callMakeWebhook('CADASTRAR_LOTE', {
    ...dadosLote,
    responsavel: dadosLote.responsavel || 'Dona Célia',
    loja: 'Loja Piloto 01 — Carrefort',
    criadoEm: new Date().toISOString(),
  });
}

/**
 * 2. Solicita análise do estoque pela Inteligência Artificial (Gemini AI)
 */
export async function analisarEstoqueMake(productIds = []) {
  const requestId = `REQ-${Date.now()}`;
  return await callMakeWebhook('ANALISAR_ESTOQUE', {
    requestId,
    productIds,
    loja: 'Loja Piloto 01 — Carrefort',
  });
}

/**
 * 3. Envia decisão de preço da gerente (ACEITAR, PERSONALIZAR ou REJEITAR)
 */
export async function enviarDecisaoPrecoMake({
  suggestionId,
  action,
  customPrice,
  decididoPor = 'Dona Célia',
  decisionId,
}) {
  const decId = decisionId || `DEC-${Date.now()}`;
  return await callMakeWebhook('DECISAO_PRECO', {
    decisionId: decId,
    suggestionId,
    action,
    customPrice: customPrice ? Number(customPrice) : undefined,
    decididoPor,
    dataDecisao: new Date().toISOString(),
  });
}

/**
 * 4. Registra movimentação de estoque física (venda, self-service, descarte, doação)
 * Envolvido em try/catch silencioso para não bloquear a experiência do usuário.
 */
export async function registrarMovimentacaoMake(dadosMovimentacao) {
  try {
    const res = await callMakeWebhook('MOVIMENTACAO_ESTOQUE', {
      ...dadosMovimentacao,
      movementId: dadosMovimentacao.id || `MOV-${Date.now()}`,
      responsavel: dadosMovimentacao.responsavel || 'Dona Célia',
      loja: 'Loja Piloto 01 — Carrefort',
      dataHora: new Date().toISOString(),
    });
    return res;
  } catch (err) {
    console.info('[FreshFlow API] Registro de movimentação remota silenciosamente tratado:', err);
    return { success: false, fallback: true };
  }
}

/**
 * Objeto apiService compatível com as chamadas do sistema
 */
export const apiService = {
  callMakeWebhook,
  cadastrarLoteMake,
  analisarEstoqueMake,
  enviarDecisaoPrecoMake,
  registrarMovimentacaoMake,

  /**
   * Consulta produtos e lotes (com fallback para mock inicial)
   */
  async getProducts() {
    return INITIAL_PRODUCTS;
  },

  /**
   * Consulta histórico de movimentações (com fallback para mock inicial)
   */
  async getMovements() {
    return INITIAL_MOVEMENTS;
  },

  /**
   * Registra movimentação no histórico local e dispara para o Make em segundo plano
   */
  async recordMovement(movement) {
    const payload = {
      ...movement,
      id: movement.id || `MOV-${Date.now().toString().slice(-6)}`,
      dataHora: new Date().toISOString(),
      responsavel: movement.responsavel || 'Dona Célia',
      loja: 'Loja Piloto 01 — Carrefort',
    };

    // Chamada remota silenciosa para o Make
    registrarMovimentacaoMake(payload).catch(() => {});

    return { success: true, movement: payload };
  },

  /**
   * Gera uma sugestão heurística local realista quando o Make estiver offline
   */
  generateLocalAiSuggestion(product) {
    const days = calculateDaysRemaining(product.dataValidade);
    const available = (product.quantidadeEmExposicao || 0) + (product.quantidadeNoSelfService || 0);

    if (days < 0 || available <= 0) return null;

    let suggestedDiscount = 20;
    let reason = 'Estoque sob monitoramento preventivo.';
    let urgency = 'NORMAL';

    if (days === 0) {
      suggestedDiscount = 40;
      reason = 'Validade no dia. Giro imediato recomendado para evitar descarte total.';
      urgency = 'VENCE_HOJE';
    } else if (days === 1) {
      suggestedDiscount = 30;
      reason = 'Vencimento em 24h. Recomendado desconto atrativo para aumentar giro.';
      urgency = 'PROXIMO_DO_VENCIMENTO';
    } else if (days <= 2) {
      suggestedDiscount = 25;
      reason = `Validade próxima (restam ${days} dias). Giro acelerado recomendado.`;
      urgency = 'PROXIMO_DO_VENCIMENTO';
    } else if (days <= 5) {
      suggestedDiscount = 20;
      reason = 'Monitoramento preventivo. Desconto moderado para acelerar escoamento.';
      urgency = 'ATENCAO';
    }

    const calculatedPrice = Number(
      Math.max(product.precoMinimo || 0, product.precoOriginal * (1 - suggestedDiscount / 100)).toFixed(2)
    );

    return {
      ativo: true,
      suggestionId: `SUG-${product.id}-${Date.now().toString().slice(-4)}`,
      precoSugerido: calculatedPrice,
      descontoSugerido: suggestedDiscount,
      descontoPercentual: suggestedDiscount,
      justificativa: reason,
      motivo: reason,
      urgency,
      status: 'PENDING',
    };
  },
};
