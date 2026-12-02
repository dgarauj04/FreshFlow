import { calculateDaysRemaining } from './rules';

const CATEGORY_IMAGES = {
  Padaria: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=600&q=80',
  'Frios e Laticínios': 'https://images.unsplash.com/photo-1486297678162-eb2a19b0a32d?auto=format&fit=crop&w=600&q=80',
  Hortifrúti: 'https://images.unsplash.com/photo-1619566636858-adf3ef46400b?auto=format&fit=crop&w=600&q=80',
};

const MOVEMENT_TYPE_ALIASES = {
  transferencia_self_service: 'self_service_transfer',
  entrada_lote: 'cadastro_lote',
};

const SUGGESTION_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED']);

/**
 * Primeira chave de uma lista de nomes candidatos que exista e não seja vazia.
 * Suporta os dois schemas observados: colunas reais do Sheets
 * (snake_case pt-BR) e o schema camelCase documentado no Make.
 */
function pick(row, ...keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

export function getProductKey(product) {
  if (!product) return '';
  if (product.groupKey) return String(product.groupKey);
  const id = product.id || product.productId || '';
  return JSON.stringify([id, product.dataValidade || '']);
}

export function withGroupKey(product) {
  if (!product) return product;
  return {
    ...product,
    groupKey: product.groupKey || JSON.stringify([product.id || product.productId, product.dataValidade]),
  };
}

export function parseSheetDate(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const utc = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    return utc.toISOString().slice(0, 10);
  }

  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);

  const br = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) {
    return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return str;
}

export function parseSheetNumber(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  const raw = String(value).replace(/[R$\s%]/g, '').trim();
  if (!raw) return fallback;

  let normalized = raw;
  if (raw.includes(',') && raw.includes('.')) {
    normalized = raw.replace(/\./g, '').replace(',', '.');
  } else if (raw.includes(',')) {
    normalized = raw.replace(',', '.');
  }

  const num = Number(normalized);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Percentual vindo do Sheets. Células com formato de porcentagem podem
 * chegar como fração (0.3) em vez de 30; valores entre 0 e 1 exclusivos
// são normalizados para pontos percentuais.
 */
export function parseSheetPercent(value, fallback = 0) {
  const num = parseSheetNumber(value, NaN);
  if (!Number.isFinite(num)) return fallback;
  if (num > 0 && num < 1) return Math.round(num * 1000) / 10;
  return num;
}

/** Retorna o primeiro valor numérico finito entre os candidatos. */
function firstNumber(candidates, fallback = 0) {
  for (const candidate of candidates) {
    const num = parseSheetNumber(candidate, NaN);
    if (Number.isFinite(num)) return num;
  }
  return fallback;
}

export function parseLotes(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (value == null || value === '') return [];

  const str = String(value).trim();
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
  } catch {
    /* texto simples */
  }

  return str.split(/[|,/]/).map((item) => item.trim()).filter(Boolean);
}

export function extractList(payload, keys = []) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];

  for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.array)) return value.array;
  }

  if (payload.data && payload.data !== payload) {
    return extractList(payload.data, keys);
  }

  return [];
}

function mapEmbeddedSuggestion(row, productId) {
  const status = String(pick(row, 'sugestaoIA_status', 'suggestionStatus') || '').toUpperCase();
  if (!SUGGESTION_STATUSES.has(status)) return null;

  const suggestedPrice = firstNumber(
    [row.sugestaoIA_precoSugerido, row.suggestedPrice, row.precoSugerido],
    NaN
  );
  if (!Number.isFinite(suggestedPrice) || suggestedPrice <= 0) return null;

  const reason = pick(row, 'sugestaoIA_justificativa', 'sugestaoIA_motivo', 'reason', 'motivo', 'justificativa');
  return {
    suggestionId: pick(row, 'id_iasugestao', 'suggestionId', 'id') || `SUG-${productId}`,
    productId,
    dataValidade: parseSheetDate(pick(row, 'dataValidade')),
    ativo: status === 'PENDING' || status === 'APPROVED',
    precoSugerido: suggestedPrice,
    descontoSugerido: parseSheetPercent(pick(row, 'sugestaoIA_descontoPercentual', 'descontoSugerido')),
    descontoPercentual: parseSheetPercent(pick(row, 'sugestaoIA_descontoPercentual', 'descontoPercentual')),
    justificativa: reason || 'Sugestão registrada na planilha.',
    motivo: reason || 'Sugestão registrada na planilha.',
    urgency: pick(row, 'sugestaoIA_urgency', 'urgency') || 'NORMAL',
    status,
    origem: 'planilha_produtos',
  };
}

export function mapSheetProduct(row) {
  if (!row || typeof row !== 'object') return null;

  const productId = String(pick(row, 'id_produto', 'productId', 'id', 'produtoId') || '').trim();
  const dataValidade = parseSheetDate(pick(row, 'dataValidade', 'validade'));
  if (!productId || !dataValidade) return null;

  const lotes = parseLotes(pick(row, 'lotes', 'lote'));
  const lote = lotes.length > 0 ? lotes.join(' / ') : String(pick(row, 'lote') || '');
  const precoOriginal = parseSheetNumber(pick(row, 'precoOriginal'));
  // Guarda contra lixo na planilha: o cenário Make já gravou serial de data
  // (ex.: 46147) em precoAtual. Preço promocional nunca é maior que o
  // original nem absurdamente alto — fora disso, volta ao original.
  let precoAtual = parseSheetNumber(pick(row, 'precoAtual'), precoOriginal);
  if (!Number.isFinite(precoAtual) || precoAtual <= 0 || precoAtual > Math.max(precoOriginal * 5, 1000)) {
    precoAtual = precoOriginal;
  }
  const categoria = pick(row, 'categoria') || 'Padaria';

  return withGroupKey({
    id: productId,
    productId,
    nome: pick(row, 'produto_nome', 'nome', 'name') || 'Produto sem nome',
    marca: pick(row, 'marca') || 'Carrefort',
    categoria,
    lote,
    lotes,
    unidade: pick(row, 'unidade') || 'un',
    quantidadeInicial: parseSheetNumber(pick(row, 'quantidadeInicial'), parseSheetNumber(pick(row, 'quantidadeEmExposicao'))),
    quantidadeEmExposicao: parseSheetNumber(pick(row, 'quantidadeEmExposicao')),
    quantidadeNoSelfService: parseSheetNumber(pick(row, 'quantidadeNoSelfService')),
    quantidadeVendida: parseSheetNumber(pick(row, 'quantidadeVendida')),
    quantidadeDoada: parseSheetNumber(pick(row, 'quantidadeDoada')),
    quantidadeDescartada: parseSheetNumber(pick(row, 'quantidadeDescartada')),
    quantidadeUtilizadaSelfService: parseSheetNumber(pick(row, 'quantidadeUtilizadaSelfService')),
    dataExposicao: parseSheetDate(pick(row, 'dataExposicao')) || dataValidade,
    dataValidade,
    precoOriginal,
    precoMinimo: parseSheetNumber(pick(row, 'precoMinimo'), Number((precoOriginal * 0.3).toFixed(2))),
    precoAtual,
    descontoPercentual:
      precoOriginal > 0 && precoAtual < precoOriginal
        ? Math.round(((precoOriginal - precoAtual) / precoOriginal) * 100)
        : 0,
    versao: parseSheetNumber(pick(row, 'versao'), 1),
    sugestaoIA: mapEmbeddedSuggestion(row, productId),
    imagemUrl: pick(row, 'imagemUrl') || CATEGORY_IMAGES[categoria] || CATEGORY_IMAGES.Padaria,
  });
}

export function mapSheetSuggestion(row) {
  if (!row || typeof row !== 'object') return null;

  const status = String(pick(row, 'status', 'situacao') || '').toUpperCase();
  if (status && !SUGGESTION_STATUSES.has(status)) {
    if (status === 'INVALIDATED' || status === 'NO_SUGGESTION') return null;
  }

  const suggestedPrice = firstNumber(
    [row.suggestedPrice, row.precoSugerido, row.sugestaoIA_precoSugerido],
    NaN
  );
  if (!Number.isFinite(suggestedPrice) || suggestedPrice <= 0) return null;

  const reason = pick(row, 'reason', 'motivo', 'justificativa', 'sugestaoIA_justificativa')
    || 'Recomendação gerada por IA.';
  const productId = pick(row, 'id_produto', 'productId', 'produtoId');
  const dataValidade = parseSheetDate(pick(row, 'dataValidade', 'validade'));

  return {
    groupKey: pick(row, 'groupKey') || (productId && dataValidade ? JSON.stringify([productId, dataValidade]) : ''),
    productId,
    dataValidade,
    suggestionId: pick(row, 'id_iasugestao', 'suggestionId', 'id'),
    ativo: status === 'PENDING' || status === 'APPROVED',
    precoSugerido: suggestedPrice,
    descontoSugerido: parseSheetPercent(pick(row, 'discountPercent', 'descontoSugerido', 'descontoPercentual')),
    descontoPercentual: parseSheetPercent(pick(row, 'discountPercent', 'descontoPercentual', 'descontoSugerido')),
    justificativa: reason,
    motivo: reason,
    urgency: pick(row, 'urgency') || 'NORMAL',
    status: status || 'PENDING',
    decisionId: pick(row, 'decisionId'),
    acaoDecisao: pick(row, 'acaoDecisao', 'acao'),
    precoFinal: firstNumber([row.precoFinal], NaN),
    decididoPor: pick(row, 'decididoPor'),
    decididoEm: pick(row, 'decididoEm'),
    criadoEm: pick(row, 'criadoEm', 'createdAt'),
    origem: 'aba_sugestoes',
  };
}

export function mapSheetMovement(row, products = [], rowIndex = 0) {
  if (!row || typeof row !== 'object') return null;

  const productId = pick(row, 'id_produto', 'productId', 'produtoId', 'idProduto');
  const related = products.find(
    (p) => getProductKey(p) === String(pick(row, 'groupKey') || '') || p.id === productId
  );
  const tipoBruto = pick(row, 'tipo', 'tipo_movimento', 'type') || 'cadastro_lote';
  const tipo = MOVEMENT_TYPE_ALIASES[tipoBruto] || tipoBruto;
  const precoFinal = firstNumber([row.precoFinal, row.precoUnitario, row.preco], NaN);
  const precoOriginal = firstNumber([row.precoAnterior, row.precoOriginal], precoFinal);
  const quantidade = parseSheetNumber(pick(row, 'quantidade', 'quantidadeMovimentada', 'quantidadeDescartada'));

  const recoveredTypes = ['venda_normal', 'venda_promocional', 'utilizacao_self_service', 'doacao'];
  const impactoTipoCalculado = tipo === 'descarte' ? 'negativo' : recoveredTypes.includes(tipo) ? 'positivo' : 'neutro';
  const impactoTipo = pick(row, 'impactoTipo') || impactoTipoCalculado;
  const impactoTexto = pick(row, 'impactoTexto') || (
    impactoTipo === 'negativo'
      ? `− R$ ${(quantidade * precoOriginal).toFixed(2).replace('.', ',')} perdido`
      : impactoTipo === 'positivo'
        ? `+ R$ ${(quantidade * precoOriginal).toFixed(2).replace('.', ',')} recuperado`
        : 'R$ 0,00'
  );

  const explicitId = pick(row, 'id_movimentacao', 'movementId', 'id', 'descarteId', 'id_descarte');
  // Fallback determinístico: Date.now() puro gerava o mesmo ID para várias
  // linhas processadas no mesmo milissegundo (chaves duplicadas na tabela).
  const fallbackSeed = [
    productId,
    pick(row, 'lote'),
    tipoBruto,
    quantidade,
    pick(row, 'dataHora', 'data', 'timestamp', 'dataDescarte'),
    pick(row, 'observacoes', 'motivo'),
    String(rowIndex),
  ].join('|');
  let hash = 0;
  for (let i = 0; i < fallbackSeed.length; i += 1) {
    hash = (hash * 31 + fallbackSeed.charCodeAt(i)) >>> 0;
  }

  return {
    id: explicitId || `MOV-${hash.toString(36)}`,
    decisionId: pick(row, 'decisionId'),
    suggestionId: pick(row, 'suggestionId', 'id_iasugestao'),
    produtoId: productId,
    produtoNome: pick(row, 'produto_nome', 'produtoNome', 'nome', 'name') || related?.nome || productId || 'Produto',
    lote: pick(row, 'lote') || related?.lote || '—',
    tipo,
    quantidade,
    precoUnitario: Number.isFinite(precoFinal) ? precoFinal : 0,
    precoOriginal: Number.isFinite(precoOriginal) ? precoOriginal : 0,
    dataHora: pick(row, 'dataHora', 'data', 'timestamp', 'dataDescarte') || new Date().toISOString(),
    responsavel: pick(row, 'responsavel', 'operador', 'responsavelNome') || 'Dona Célia',
    impactoTipo,
    impactoTexto,
    observacoes: pick(row, 'observacoes', 'motivo', 'observacao') || '',
    acaoDecisao: pick(row, 'acaoDecisao'),
    dataValidade: parseSheetDate(pick(row, 'dataValidade')),
  };
}

function suggestionRank(sug) {
  // PENDING primeiro; depois por data de criação/decisão mais recente.
  const statusRank = sug.status === 'PENDING' ? 0 : sug.status === 'APPROVED' ? 1 : 2;
  const time = Date.parse(String(sug.criadoEm || sug.decididoEm || '')) || 0;
  return [statusRank, -time];
}

function compareSuggestions(a, b) {
  const [ra, ta] = suggestionRank(a);
  const [rb, tb] = suggestionRank(b);
  return ra - rb || ta - tb;
}

export function mergeProductsWithSuggestions(productRows = [], suggestionRows = []) {
  const products = productRows.map(mapSheetProduct).filter(Boolean);
  const suggestions = suggestionRows.map(mapSheetSuggestion).filter(Boolean);

  const byKey = new Map();
  const byProductId = new Map();
  suggestions
    .slice()
    .sort(compareSuggestions)
    .forEach((sug) => {
      const key = sug.groupKey ? String(sug.groupKey) : '';
      if (key && !byKey.has(key)) byKey.set(key, sug);
      if (sug.productId && !byProductId.has(sug.productId)) byProductId.set(sug.productId, sug);
    });

  return products.map((product) => {
    const sug = byKey.get(getProductKey(product)) || byProductId.get(product.id);
    // A aba SugestoesIA é a fonte canônica; a sugestão embutida na linha
    // de Produtos serve apenas de fallback quando a aba não tem registro.
    if (sug) return { ...product, sugestaoIA: sug };
    return product;
  });
}

export function mapRemoteSuggestionOntoProduct(product, remote) {
  if (!remote) return product;
  const mapped = mapSheetSuggestion(remote);
  if (!mapped || mapped.status !== 'PENDING') return product;
  return { ...product, sugestaoIA: mapped };
}

export function isEligibleForAi(product) {
  const days = calculateDaysRemaining(product.dataValidade);
  const available = (product.quantidadeEmExposicao || 0) + (product.quantidadeNoSelfService || 0);
  return days >= 0 && days <= 7 && available > 0;
}
