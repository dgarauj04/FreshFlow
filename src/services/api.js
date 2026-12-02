import { INITIAL_PRODUCTS, INITIAL_MOVEMENTS } from '../data/mock';
import { calculateDaysRemaining, MAX_DISCOUNT_PERCENT } from '../utils/rules';
import {
  extractList,
  isEligibleForAi,
  mapRemoteSuggestionOntoProduct,
  mapSheetMovement,
  mergeProductsWithSuggestions,
  parseSheetNumber,
  withGroupKey,
} from '../utils/sheetsMapper';

export const VITE_MAKE_WEBHOOK_URL =
  import.meta.env.VITE_MAKE_WEBHOOK_URL;

export const VITE_GOOGLE_SHEETS_URL =
  import.meta.env.VITE_GOOGLE_SHEETS_URL;

function parseGoogleVisualizationResponse(text) {
  const jsonText = text
    .replace(/^\s*\/\*O_o\*\/\s*/, '')
    .replace(/^\s*google\.visualization\.Query\.setResponse\(/, '')
    .replace(/\);?\s*$/, '');
  const response = JSON.parse(jsonText);
  if (response?.status === 'error') throw new Error(response.errors?.[0]?.detailed_message || 'A planilha recusou a consulta.');
  const columns = (response.table?.cols || []).map((column) => column.label || column.id);
  return (response.table?.rows || []).map((row) => Object.fromEntries(columns.map((column, index) => {
    const cell = row.c?.[index];
    const value = cell?.v;
    return [column, typeof value === 'string' && /^Date\(/.test(value) ? (cell.f || value) : (value ?? '')];
  })));
}

async function consultarAbaSheets(sheetName) {
  const match = VITE_GOOGLE_SHEETS_URL?.match(/\/spreadsheets\/d\/([^/]+)/);
  if (!match) throw new Error('VITE_GOOGLE_SHEETS_URL não contém um ID válido.');
  const url = new URL(`https://docs.google.com/spreadsheets/d/${match[1]}/gviz/tq`);
  url.searchParams.set('tqx', 'out:json');
  url.searchParams.set('sheet', sheetName);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Google Sheets respondeu com HTTP ${response.status} (${sheetName}).`);
  return parseGoogleVisualizationResponse(await response.text());
}

async function consultarDadosSheets() {
  const [produtos, sugestoes, movimentacoes, descartes] = await Promise.all([
    consultarAbaSheets('Produtos'),
    consultarAbaSheets('SugestoesIA'),
    consultarAbaSheets('Movimentacoes'),
    consultarAbaSheets('Descarte'),
  ]);
  return { produtos, sugestoes, movimentacoes, descartes };
}

function isAcceptedPayload(payload, rawText) {
  const text = (rawText || payload?.message || payload?.status || '').toString().trim().toLowerCase();
  return text === 'accepted' || payload?.accepted === true;
}

function unwrapPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (payload.dados && typeof payload.dados === 'object') return { ...payload, ...payload.dados };
  if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return { ...payload, ...payload.data };
  }
  return payload;
}

/**
 * Função central para chamadas ao Webhook unificado do Make.com
 */
export async function callMakeWebhook(tipo_operacao, dados = {}, timeoutMs = 20000) {
  if (!VITE_MAKE_WEBHOOK_URL) {
    return {
      success: false,
      fallback: true,
      error: 'URL do webhook Make.com não configurada.',
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const payload = {
    tipo_operacao,
    dados,
  };

  try {
    const response = await fetch(VITE_MAKE_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const contentType = response.headers.get('content-type') || '';
    const rawText = await response.text();
    let json = null;

    if (contentType.includes('application/json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('[')) {
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    }

    if (!response.ok) {
      throw new Error(`Make Webhook respondeu com HTTP ${response.status}`);
    }

    if (isAcceptedPayload(json, rawText)) {
      return { success: true, accepted: true, message: 'Accepted' };
    }

    if (json) {
      return { success: true, ...unwrapPayload(json) };
    }

    return { success: true, message: rawText };
  } catch (error) {
    clearTimeout(timeoutId);
    console.warn(
      `[FreshFlow API] Falha na operação "${tipo_operacao}" via Make.com. Utilizando fallback local seguro:`,
      error.name === 'AbortError' ? 'Tempo limite de resposta esgotado' : error.message
    );
    return {
      success: false,
      error: error.message,
      isTimeout: error.name === 'AbortError',
      fallback: true,
    };
  }
}

export async function cadastrarLoteMake(dadosLote) {
  return callMakeWebhook('CADASTRAR_LOTE', {
    ...dadosLote,
    quantidadeInicial: Number(dadosLote.quantidadeInicial),
    precoOriginal: Number(dadosLote.precoOriginal),
    descontoInicial: Number(dadosLote.descontoInicial || 0),
    responsavel: dadosLote.responsavel || 'Dona Célia',
    loja: 'Loja Piloto 01 — Carrefort',
  });
}

export async function analisarEstoqueMake(productIds = []) {
  const requestId = `REQ-${Date.now()}`;
  return callMakeWebhook(
    'ANALISAR_ESTOQUE',
    {
      requestId,
      productIds,
      loja: 'Loja Piloto 01 — Carrefort',
    },
    90000
  );
}

export async function enviarDecisaoPrecoMake({
  suggestionId,
  action,
  tipo_action,
  customPrice,
  decididoPor = 'Dona Célia',
  decisionId,
  productId,
  dataValidade,
  groupKey,
}) {
  const decId = decisionId || `DEC-${Date.now()}`;
  const resolvedAction = tipo_action || action;
  const payload = {
    decisionId: decId,
    suggestionId,
    tipo_action: resolvedAction,
    action: resolvedAction,
    decididoPor,
  };

  // Campos complementares para o Make correlacionar a decisão ao lote
  // mesmo quando a sugestão ainda não existir na aba SugestoesIA.
  if (productId) payload.productId = productId;
  if (dataValidade) payload.dataValidade = dataValidade;
  if (groupKey) payload.groupKey = groupKey;

  if (resolvedAction === 'PERSONALIZAR' || resolvedAction === 'ACEITAR') {
    if (customPrice != null && customPrice !== '') {
      payload.customPrice = Number(customPrice);
      payload.precoFinal = Number(customPrice);
    }
  }

  return callMakeWebhook('DECISAO_PRECO', payload);
}

export async function descartarLoteMake(dadosDescarte) {
  return callMakeWebhook('DESCARTAR_LOTE', {
    ...dadosDescarte,
    responsavel: dadosDescarte.responsavel || 'Dona Célia',
  });
}

export async function registrarMovimentacaoMake(dadosMovimentacao) {
  try {
    return await callMakeWebhook('MOVIMENTACAO_ESTOQUE', {
      ...dadosMovimentacao,
      movementId: dadosMovimentacao.id || `MOV-${Date.now()}`,
      responsavel: dadosMovimentacao.responsavel || 'Dona Célia',
      loja: 'Loja Piloto 01 — Carrefort',
      dataHora: dadosMovimentacao.dataHora || new Date().toISOString(),
    });
  } catch (err) {
    console.info('[FreshFlow API] Registro de movimentação remota silenciosamente tratado:', err);
    return { success: false, fallback: true };
  }
}

function applyLocalSuggestionsFromRemote(products, response) {
  const results = extractList(response, ['results', 'sugestoes', 'SugestoesIA', 'items']);
  if (!results.length) return { products, applied: 0 };

  const byKey = new Map();
  const byId = new Map();
  results.forEach((item) => {
    if (item.groupKey) byKey.set(String(item.groupKey), item);
    const id = item.productId || item.id;
    if (id) byId.set(String(id), item);
  });

  let applied = 0;
  const next = products.map((product) => {
    const remote = byKey.get(product.groupKey) || byId.get(product.id);
    if (!remote) return product;
    const updated = mapRemoteSuggestionOntoProduct(product, remote);
    if (updated !== product) applied += 1;
    return updated;
  });

  return { products: next, applied };
}

export const apiService = {
  callMakeWebhook,
  cadastrarLoteMake,
  analisarEstoqueMake,
  enviarDecisaoPrecoMake,
  registrarMovimentacaoMake,
  descartarLoteMake,

  async getOperationalData() {
    let productRows = [];
    let suggestionRows = [];
    let movementRows = [];
    let discardRows = [];
    let source = 'mock';
    let loadError = null;

    // Leitura das 4 abas via endpoint público gviz do Google Sheets
    // (sem credenciais privadas; Make permanece apenas para escrita).
    try {
      const sheets = await consultarDadosSheets();
      if (sheets.produtos.length > 0) {
        productRows = sheets.produtos;
        suggestionRows = sheets.sugestoes;
        movementRows = sheets.movimentacoes;
        discardRows = sheets.descartes;
        source = 'sheets';
      }
    } catch (error) {
      loadError = error.message;
      console.warn('[FreshFlow API] Leitura direta do Google Sheets falhou:', error.message);
    }

    if (productRows.length > 0) {
      const products = mergeProductsWithSuggestions(productRows, suggestionRows);

      // A aba Descarte e as linhas tipo='descarte' da aba Movimentacoes
      // registram o mesmo evento; deduplicamos por produto+data+quantidade
      // para não contar a perda duas vezes no histórico.
      const seenDiscards = new Set(movementRows
        .filter((row) => (row.tipo || row.tipo_movimento || row.type) === 'descarte')
        .map((row) => [
          row.id_produto || row.productId || row.produtoId,
          row.dataHora || row.dataDescarte || row.data,
          row.quantidade ?? row.quantidadeDescartada,
        ].join('|')));
      const extraDiscards = discardRows
        .map((row) => ({
          ...row,
          tipo: 'descarte',
          quantidade: row.quantidade ?? row.quantidadeDescartada,
          dataHora: row.dataHora || row.dataDescarte,
          movementId: row.movementId || row.id_movimentacao || row.id_descarte || row.descarteId,
        }))
        .filter((row) => !seenDiscards.has([
          row.id_produto || row.productId || row.produtoId,
          row.dataHora,
          row.quantidade,
        ].join('|')));
      const movements = [...movementRows, ...extraDiscards]
        .map((row, index) => mapSheetMovement(row, products, index))
        .filter(Boolean);
      return { products, movements, source };
    }

    return {
      products: INITIAL_PRODUCTS.map(withGroupKey),
      movements: INITIAL_MOVEMENTS,
      source: 'mock',
      error: loadError || 'Nenhuma fonte de dados respondeu. Exibindo dados demonstrativos.',
    };
  },

  async getProducts() {
    const data = await this.getOperationalData();
    return data.products;
  },

  async getMovements() {
    const data = await this.getOperationalData();
    return data.movements;
  },

  async recordMovement(movement, { syncRemote = false } = {}) {
    const payload = {
      ...movement,
      id: movement.id || `MOV-${Date.now().toString().slice(-6)}`,
      dataHora: movement.dataHora || new Date().toISOString(),
      responsavel: movement.responsavel || 'Dona Célia',
      loja: 'Loja Piloto 01 — Carrefort',
    };

    if (syncRemote) {
      registrarMovimentacaoMake(payload).catch(() => {});
    }

    return { success: true, movement: payload };
  },

  applyRemoteAiResults(products, response) {
    return applyLocalSuggestionsFromRemote(products, response);
  },

  generateLocalAiSuggestion(product) {
    const days = calculateDaysRemaining(product.dataValidade);
    if (!isEligibleForAi(product)) return null;

    let suggestedDiscount = 15;
    let reason = 'Produto na janela FEFO de 0 a 7 dias. Desconto preventivo para acelerar o giro.';
    let urgency = 'PROXIMO_DO_VENCIMENTO';

    if (days === 0) {
      suggestedDiscount = 40;
      reason = 'Validade no dia. Giro imediato recomendado para evitar descarte total.';
      urgency = 'VENCE_HOJE';
    } else if (days <= 2) {
      suggestedDiscount = 30;
      reason = `Vencimento em ${days} dia(s). Recomendado desconto atrativo para aumentar giro.`;
      urgency = 'PROXIMO_DO_VENCIMENTO';
    } else if (days <= 7) {
      suggestedDiscount = 20;
      reason = `Validade próxima (restam ${days} dias). Giro acelerado recomendado.`;
      urgency = 'PROXIMO_DO_VENCIMENTO';
    }

    const floor = Math.max(
      parseSheetNumber(product.precoMinimo),
      Math.ceil(product.precoOriginal * 100 * (1 - MAX_DISCOUNT_PERCENT / 100)) / 100
    );
    const calculatedPrice = Number(
      Math.max(floor, product.precoOriginal * (1 - suggestedDiscount / 100)).toFixed(2)
    );
    const discountPercent = product.precoOriginal
      ? Math.round(((product.precoOriginal - calculatedPrice) / product.precoOriginal) * 100)
      : suggestedDiscount;

    return {
      ativo: true,
      suggestionId: `SUG-${product.id}-${Date.now().toString().slice(-4)}`,
      precoSugerido: calculatedPrice,
      descontoSugerido: discountPercent,
      descontoPercentual: discountPercent,
      justificativa: reason,
      motivo: reason,
      urgency,
      status: 'PENDING',
    };
  },
};
