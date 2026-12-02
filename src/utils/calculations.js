import { calculateDaysRemaining, getTodaySaoPaulo, addDaysToISODate } from './rules';

function availableStock(product) {
  return (Number(product.quantidadeEmExposicao) || 0) + (Number(product.quantidadeNoSelfService) || 0);
}

/**
 * Cálculos dinâmicos de KPIs e métricas do FreshFlow
 */

export function calculateDashboardKpis(products, movements) {
  // Lotes com saldo disponível são os únicos considerados "estoque ativo"
  // para os indicadores de urgência. Lotes zerados ou já descartados
  // não entram na contagem do dashboard.
  const activeProducts = products.filter((p) => availableStock(p) > 0);

  // 1. Produtos com vencimento crítico (Vence Hoje ou Amanhã)
  let venceHojeCount = 0;
  let venceAmanhaCount = 0;
  let pendentesIaCount = 0;
  let potencialIaEconomia = 0;

  activeProducts.forEach((p) => {
    const days = calculateDaysRemaining(p.dataValidade);
    if (days === 0) venceHojeCount++;
    if (days === 1) venceAmanhaCount++;

    if (p.sugestaoIA && p.sugestaoIA.status === 'PENDING') {
      pendentesIaCount++;
      const disp = availableStock(p);
      const diffPreco = (p.precoOriginal || 0) - (p.sugestaoIA.precoSugerido || 0);
      potencialIaEconomia += Math.max(0, diffPreco * disp);
    }
  });

  const atencaoCriticaTotal = venceHojeCount + venceAmanhaCount;

  // 2. Total de recuperação a partir das movimentações e histórico
  let unidadesRecuperadas = 0;
  let valorRecuperado = 0;
  let unidadesDescartadas = 0;
  let valorDescartado = 0;

  // Movimentações operacionais registradas
  movements.forEach((m) => {
    const qtd = Number(m.quantidade) || 0;
    const precoOrig = Number(m.precoOriginal) || Number(m.precoUnitario) || 0;

    if (['venda_promocional', 'doacao', 'utilizacao_self_service', 'venda_normal'].includes(m.tipo)) {
      unidadesRecuperadas += qtd;
      valorRecuperado += qtd * precoOrig;
    } else if (m.tipo === 'descarte') {
      unidadesDescartadas += qtd;
      valorDescartado += qtd * precoOrig;
    }
  });

  // Também somamos histórico consolidado dos 51 produtos se existirem valores pré-registrados
  products.forEach((p) => {
    const orig = Number(p.precoOriginal) || 0;
    const recQtd = (Number(p.quantidadeVendida) || 0) +
                   (Number(p.quantidadeDoada) || 0) +
                   (Number(p.quantidadeUtilizadaSelfService) || 0);
    const descQtd = Number(p.quantidadeDescartada) || 0;

    unidadesRecuperadas += recQtd;
    valorRecuperado += recQtd * orig;
    unidadesDescartadas += descQtd;
    valorDescartado += descQtd * orig;
  });

  const totalMovimentado = unidadesRecuperadas + unidadesDescartadas;
  const taxaAproveitamento = totalMovimentado > 0
    ? Math.round((unidadesRecuperadas / totalMovimentado) * 100)
    : 91;

  // Distribuição por urgência — apenas lotes com estoque disponível.
  // Cada lote cai em exatamente uma categoria (faixas mutuamente exclusivas).
  const distribuicaoUrgencia = {
    vencido: 0,
    hojeAmanha: 0,
    proximo: 0,
    atencao: 0,
    normal: 0,
    total: activeProducts.length,
  };

  activeProducts.forEach((p) => {
    const days = calculateDaysRemaining(p.dataValidade);
    if (days < 0) distribuicaoUrgencia.vencido++;
    else if (days === 0) distribuicaoUrgencia.hojeAmanha++;
    else if (days <= 7) distribuicaoUrgencia.proximo++;
    else if (days <= 15) distribuicaoUrgencia.atencao++;
    else distribuicaoUrgencia.normal++;
  });

  return {
    desperdicioEvitadoValor: valorRecuperado,
    alimentosRecuperadosQtd: unidadesRecuperadas,
    atencaoCriticaLotes: atencaoCriticaTotal,
    venceHojeCount,
    venceAmanhaCount,
    sugestoesIaPendentes: pendentesIaCount,
    potencialIaEconomia,
    taxaAproveitamento,
    descartadosQtd: unidadesDescartadas,
    descartadosValor: valorDescartado,
    distribuicaoUrgencia,
  };
}

const RECOVERED_MOVEMENT_TYPES = [
  'venda_normal',
  'venda_promocional',
  'utilizacao_self_service',
  'doacao',
];

function movementDayKey(dataHora) {
  if (!dataHora) return '';
  const str = String(dataHora);
  const iso = str.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const br = str.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  return '';
}

function dayLabel(isoDate, isToday) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const weekday = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, d, 12)))
    .replace('.', '');
  return isToday ? `${weekday} ${d} (hoje)` : `${weekday} ${d}`;
}

/**
 * Série dos últimos 7 dias (hoje incluso, fuso America/Sao_Paulo)
 * calculada a partir das movimentações reais carregadas.
 * Cada item: { dia, recuperado, descartado, isToday }.
 */
export function buildDailyWasteSeries(movements = []) {
  const today = getTodaySaoPaulo();
  const buckets = [];
  for (let i = 6; i >= 0; i--) {
    const iso = addDaysToISODate(today, -i);
    buckets.push({
      iso,
      dia: dayLabel(iso, i === 0),
      recuperado: 0,
      descartado: 0,
      isToday: i === 0,
    });
  }
  const indexByDay = new Map(buckets.map((b, idx) => [b.iso, idx]));

  movements.forEach((m) => {
    const day = movementDayKey(m.dataHora);
    const idx = indexByDay.get(day);
    if (idx === undefined) return;
    const qty = Number(m.quantidade) || 0;
    const unit = Number(m.precoOriginal) || Number(m.precoUnitario) || 0;
    const valor = qty * unit;
    if (m.tipo === 'descarte') {
      buckets[idx].descartado += valor;
    } else if (RECOVERED_MOVEMENT_TYPES.includes(m.tipo)) {
      buckets[idx].recuperado += valor;
    }
  });

  return buckets.map((b) => ({
    dia: b.dia,
    iso: b.iso,
    recuperado: Math.round(b.recuperado * 100) / 100,
    descartado: Math.round(b.descartado * 100) / 100,
    isToday: b.isToday,
  }));
}
