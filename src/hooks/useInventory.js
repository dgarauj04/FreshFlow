import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  apiService,
  cadastrarLoteMake,
  analisarEstoqueMake,
  enviarDecisaoPrecoMake,
  descartarLoteMake,
  registrarMovimentacaoMake,
  VITE_MAKE_WEBHOOK_URL,
} from '../services/api';
import {
  calculateDaysRemaining,
  getUrgencyMetadata,
  getTodaySaoPaulo,
  sortFefo,
  validatePromoPrice,
  isActionAllowed,
  MAX_DISCOUNT_PERCENT,
} from '../utils/rules';
import { calculateDashboardKpis, buildDailyWasteSeries } from '../utils/calculations';
import { getProductKey, isEligibleForAi, withGroupKey } from '../utils/sheetsMapper';

// Escritas remotas só são exigidas quando o webhook do Make está configurado.
// Sem VITE_MAKE_WEBHOOK_URL o app opera em modo demonstração (dados e
// alterações apenas em memória), claramente sinalizado na interface.
const REMOTE_WRITES_ENABLED = Boolean(VITE_MAKE_WEBHOOK_URL);

export function useInventory() {
  const [products, setProducts] = useState([]);
  const [movements, setMovements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [dataSource, setDataSource] = useState('loading'); // 'sheets' | 'mock'
  const [dataError, setDataError] = useState(null);
  const [activeTab, setActiveTab] = useState('dashboard'); // 'dashboard' | 'inventory' | 'movements' | 'offers'

  // Filtros Globais
  const [categoryFilter, setCategoryFilter] = useState('Todas'); // 'Todas' | 'Padaria' | 'Frios e Laticínios' | 'Hortifrúti'
  const [searchQuery, setSearchQuery] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState('Todos');

  // Modais e Feedback
  const [isLotModalOpen, setIsLotModalOpen] = useState(false);
  const [destinationModalItem, setDestinationModalItem] = useState(null);
  const [customPriceModalItem, setCustomPriceModalItem] = useState(null);
  const [aiSimulationLoading, setAiSimulationLoading] = useState(false);
  const [toasts, setToasts] = useState([]);

  // Histórico de snapshot para "Desfazer"
  const [historySnapshots, setHistorySnapshots] = useState([]);

  const addToast = useCallback((message, type = 'info', undoAction = null) => {
    const id = Date.now().toString() + Math.random().toString(36).substring(2, 6);
    const newToast = { id, message, type, undoAction };
    setToasts((prev) => [...prev, newToast]);

    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5500);
  }, []);

  const applyOperationalData = useCallback((data) => {
    setProducts(data.products || []);
    setMovements(data.movements || []);
    setDataSource(data.source || 'mock');
    setDataError(data.error || null);
  }, []);

  const refreshData = useCallback(async () => {
    setRefreshing(true);
    try {
      const data = await apiService.getOperationalData();
      applyOperationalData(data);
    } finally {
      setRefreshing(false);
    }
  }, [applyOperationalData]);

  useEffect(() => {
    async function loadData() {
      setLoading(true);
      const data = await apiService.getOperationalData();
      applyOperationalData(data);
      setLoading(false);
      if (data.source === 'sheets') {
        addToast('Dados carregados diretamente do Google Sheets.', 'success');
      } else {
        addToast(
          data.error
            ? `Falha ao carregar dados reais: ${data.error} Exibindo demonstração.`
            : 'Google Sheets indisponível. Exibindo dados demonstrativos locais.',
          'info'
        );
      }
    }
    loadData();
  }, [addToast, applyOperationalData]);

  const removeToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Salvar snapshot para desfazer
  const pushSnapshot = useCallback(() => {
    setHistorySnapshots((prev) => [
      ...prev.slice(-9),
      {
        products: JSON.parse(JSON.stringify(products)),
        movements: JSON.parse(JSON.stringify(movements)),
      },
    ]);
  }, [products, movements]);

  // Desfazer última alteração
  const undoLastAction = useCallback(() => {
    setHistorySnapshots((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setProducts(last.products);
      setMovements(last.movements);
      addToast('Ação desfeita com sucesso.', 'info');
      return prev.slice(0, -1);
    });
  }, [addToast]);

  // Confirma uma escrita remota antes de aplicar mudanças locais.
  // - Sem webhook configurado: modo demonstração, alteração só em memória.
  // - Com webhook: exige success=true do Make; em falha, nada é aplicado.
  // Retorna true quando a alteração local pode prosseguir.
  const confirmRemoteWrite = useCallback(
    (makeRes, successMessage) => {
      if (!REMOTE_WRITES_ENABLED) {
        addToast(
          'Modo demonstração: alteração aplicada apenas nesta sessão (Make.com não configurado).',
          'info'
        );
        return true;
      }
      if (!makeRes?.success) {
        addToast(
          `Falha ao persistir no Make/Google Sheets: ${makeRes?.error || 'resposta inválida do Make'}. Nenhuma alteração foi aplicada.`,
          'error'
        );
        return false;
      }
      if (successMessage) addToast(successMessage, 'success');
      // Reconcilia com a fonte de verdade (planilha) em segundo plano.
      refreshData();
      return true;
    },
    [addToast, refreshData]
  );

  // 1. Aceitar sugestão da IA (1 clique) -> Envia "ACEITAR" ao Make
  const acceptAiSuggestion = useCallback(
    async (productId) => {
      const target = products.find((p) => getProductKey(p) === productId || p.id === productId);
      if (!target || !target.sugestaoIA) return;
      if (target.sugestaoIA.status !== 'PENDING') {
        addToast('Esta sugestão já foi decidida anteriormente.', 'info');
        return;
      }
      const targetKey = getProductKey(target);

      const days = calculateDaysRemaining(target.dataValidade);
      if (days < 0) {
        addToast('Produto vencido não pode receber preço promocional. Use o descarte.', 'error');
        return;
      }

      const suggestedPrice = Number(target.sugestaoIA.precoSugerido);
      const discount = Number(target.sugestaoIA.descontoPercentual || target.sugestaoIA.descontoSugerido || 0);
      const available = (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0);
      const potentialRecovery = available * suggestedPrice;
      const suggestionId = target.sugestaoIA.suggestionId || target.sugestaoIA.id;

      const makeRes = await enviarDecisaoPrecoMake({
        decisionId: `DEC-${Date.now()}`,
        suggestionId,
        tipo_action: 'ACEITAR',
        customPrice: suggestedPrice,
        decididoPor: 'Dona Célia',
        productId: target.id || target.productId,
        dataValidade: target.dataValidade,
        groupKey: target.groupKey || targetKey,
      });

      if (!confirmRemoteWrite(
        makeRes,
        `Sugestão da IA aplicada: R$ ${suggestedPrice.toFixed(2).replace('.', ',')} (${discount}% off) · Item disponível na Vitrine`
      )) return;

      pushSnapshot();
      setProducts((prev) =>
        prev.map((p) => {
          if (getProductKey(p) === targetKey) {
            return {
              ...p,
              precoAtual: suggestedPrice,
              descontoPercentual: discount,
              sugestaoIA: {
                ...p.sugestaoIA,
                status: 'APPROVED',
              },
              justApproved: true,
            };
          }
          return p;
        })
      );

      // Registra movimentação local para feedback imediato; a versão
      // canônica vem da aba Movimentacoes após o refresh.
      const mov = {
        produtoId: target.id,
        produtoNome: target.nome,
        lote: target.lote,
        tipo: 'preco_alterado_ia',
        quantidade: available,
        precoUnitario: suggestedPrice,
        precoOriginal: target.precoOriginal,
        responsavel: 'Dona Célia',
        impactoTipo: 'positivo',
        impactoTexto: `+ R$ ${potentialRecovery.toFixed(2).replace('.', ',')} potencial recuperado`,
        observacoes: `Sugestão da IA aceita com desconto de ${discount}%. Preço ajustado para R$ ${suggestedPrice.toFixed(2).replace('.', ',')}.`,
      };

      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);

      setTimeout(() => {
        setProducts((prev) =>
          prev.map((p) => (getProductKey(p) === targetKey ? { ...p, justApproved: false } : p))
        );
      }, 1500);
    },
    [products, pushSnapshot, confirmRemoteWrite, addToast]
  );

  // 2. Rejeitar sugestão da IA -> Envia "REJEITAR" ao Make
  const rejectAiSuggestion = useCallback(
    async (productId) => {
      const target = products.find((p) => getProductKey(p) === productId || p.id === productId);
      if (!target || !target.sugestaoIA) return;
      if (target.sugestaoIA.status !== 'PENDING') {
        addToast('Esta sugestão já foi decidida anteriormente.', 'info');
        return;
      }
      const targetKey = getProductKey(target);

      const suggestionId = target.sugestaoIA.suggestionId || target.sugestaoIA.id;

      const makeRes = await enviarDecisaoPrecoMake({
        decisionId: `DEC-${Date.now()}`,
        suggestionId,
        tipo_action: 'REJEITAR',
        decididoPor: 'Dona Célia',
        productId: target.id || target.productId,
        dataValidade: target.dataValidade,
        groupKey: target.groupKey || targetKey,
      });

      if (!confirmRemoteWrite(
        makeRes,
        `Sugestão rejeitada. Preço mantido em R$ ${target.precoOriginal.toFixed(2).replace('.', ',')}`
      )) return;

      pushSnapshot();
      setProducts((prev) =>
        prev.map((p) => {
          if (getProductKey(p) === targetKey) {
            return {
              ...p,
              precoAtual: p.precoOriginal,
              descontoPercentual: 0,
              sugestaoIA: {
                ...p.sugestaoIA,
                status: 'REJECTED',
              },
            };
          }
          return p;
        })
      );

      const mov = {
        produtoId: target.id,
        produtoNome: target.nome,
        lote: target.lote,
        tipo: 'sugestao_rejeitada',
        quantidade: (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0),
        precoUnitario: target.precoOriginal,
        precoOriginal: target.precoOriginal,
        responsavel: 'Dona Célia',
        impactoTipo: 'neutro',
        impactoTexto: 'R$ 0,00',
        observacoes: `Sugestão de preço rejeitada. Preço mantido em R$ ${target.precoOriginal.toFixed(2).replace('.', ',')}.`,
      };

      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);
    },
    [products, pushSnapshot, confirmRemoteWrite, addToast]
  );

  // 3. Personalizar Preço -> Validação estrita e envio de "PERSONALIZAR" ao Make
  const customizePrice = useCallback(
    async (productId, customPrice) => {
      const target = products.find((p) => getProductKey(p) === productId || p.id === productId);
      if (!target) return false;
      const targetKey = getProductKey(target);

      const numCustom = Number(customPrice);
      const minLimit = Math.max(
        Number(target.precoMinimo || 0),
        Math.ceil(target.precoOriginal * 100 * (1 - MAX_DISCOUNT_PERCENT / 100)) / 100
      );

      // Validação determinística
      if (isNaN(numCustom) || numCustom <= 0) {
        addToast('O preço deve ser superior a zero.', 'error');
        return false;
      }
      if (numCustom > target.precoOriginal) {
        addToast('O preço promocional não pode ser superior ao preço original.', 'error');
        return false;
      }
      if (numCustom < minLimit) {
        addToast(
          `Preço abaixo do piso permitido (mínimo de R$ ${minLimit.toFixed(2).replace('.', ',')} para respeitar o teto de 70% de desconto).`,
          'error'
        );
        return false;
      }

      const validation = validatePromoPrice(target.precoOriginal, numCustom, target.precoMinimo);
      if (!validation.valid) {
        addToast(validation.message, 'error');
        return false;
      }

      const finalPrice = validation.calculatedPrice;
      const discount = validation.discountPercent;
      const available = (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0);
      const potentialRecovery = available * finalPrice;
      const suggestionId = target.sugestaoIA?.suggestionId || target.sugestaoIA?.id;

      const makeRes = await enviarDecisaoPrecoMake({
        decisionId: `DEC-${Date.now()}`,
        suggestionId,
        tipo_action: 'PERSONALIZAR',
        customPrice: finalPrice,
        decididoPor: 'Dona Célia',
        productId: target.id || target.productId,
        dataValidade: target.dataValidade,
        groupKey: target.groupKey || targetKey,
      });

      if (!confirmRemoteWrite(
        makeRes,
        `Preço personalizado aplicado: R$ ${finalPrice.toFixed(2).replace('.', ',')} (${discount}% off) · Publicado na Vitrine`
      )) return false;

      pushSnapshot();
      setProducts((prev) =>
        prev.map((p) => {
          if (getProductKey(p) === targetKey) {
            return {
              ...p,
              precoAtual: finalPrice,
              descontoPercentual: discount,
              sugestaoIA: p.sugestaoIA
                ? { ...p.sugestaoIA, status: 'APPROVED', precoSugerido: finalPrice, descontoPercentual: discount }
                : {
                    ativo: true,
                    status: 'APPROVED',
                    precoSugerido: finalPrice,
                    descontoPercentual: discount,
                    justificativa: 'Preço personalizado manualmente pela gerente.',
                  },
              justApproved: true,
            };
          }
          return p;
        })
      );

      const mov = {
        produtoId: target.id,
        produtoNome: target.nome,
        lote: target.lote,
        tipo: 'preco_personalizado',
        quantidade: available,
        precoUnitario: finalPrice,
        precoOriginal: target.precoOriginal,
        responsavel: 'Dona Célia',
        impactoTipo: 'positivo',
        impactoTexto: `+ R$ ${potentialRecovery.toFixed(2).replace('.', ',')} recuperado`,
        observacoes: `Preço personalizado definido manualmente pela gerente para R$ ${finalPrice.toFixed(2).replace('.', ',')} (${discount}% off).`,
      };

      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);

      setTimeout(() => {
        setProducts((prev) =>
          prev.map((p) => (getProductKey(p) === targetKey ? { ...p, justApproved: false } : p))
        );
      }, 1500);

      return true;
    },
    [products, pushSnapshot, confirmRemoteWrite, addToast]
  );

  // 4. Registrar Destino Operacional (Descarte, Venda Normal, Venda Promocional, Self-Service)
  const registerDestination = useCallback(
    async (productId, actionType, quantity, notes = '') => {
      const target = products.find((p) => getProductKey(p) === productId || p.id === productId);
      if (!target) return false;
      const targetKey = getProductKey(target);

      if (!isActionAllowed(target, actionType)) {
        addToast(
          'Ação não permitida para este lote. Produtos vencidos só podem ser descartados!',
          'error'
        );
        return false;
      }

      const qty = parseInt(quantity, 10);
      const available = (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0);

      if (isNaN(qty) || qty <= 0 || qty > available) {
        addToast(`Quantidade inválida. Saldo máximo disponível: ${available} un.`, 'error');
        return false;
      }

      const actionLabels = {
        venda_normal: 'Venda Normal',
        venda_promocional: 'Venda Promocional',
        self_service_transfer: 'Transferência para Self-Service',
        utilizacao_self_service: 'Utilização Efetiva no Self-Service',
        descarte: 'Descarte Sanitário',
      };

      const origPrice = Number(target.precoOriginal) || 0;
      const currentPrice = Number(target.precoAtual) || origPrice;

      let impactoTipo = 'positivo';
      let impactoTexto = `+ R$ ${(qty * origPrice).toFixed(2).replace('.', ',')} recuperado`;

      if (actionType === 'descarte') {
        impactoTipo = 'negativo';
        impactoTexto = `− R$ ${(qty * origPrice).toFixed(2).replace('.', ',')} perdido`;
      } else if (actionType === 'self_service_transfer') {
        impactoTipo = 'neutro';
        impactoTexto = 'Transferência interna';
      }

      const mov = {
        produtoId: target.id,
        produtoNome: target.nome,
        lote: target.lote,
        tipo: actionType,
        quantidade: qty,
        precoUnitario: currentPrice,
        precoOriginal: origPrice,
        responsavel: 'Dona Célia',
        impactoTipo,
        impactoTexto,
        observacoes:
          notes || `${actionLabels[actionType] || actionType} de ${qty} un. confirmada pela gerente.`,
      };

      // Descarte: a rota DESCARTAR_LOTE do Make grava as abas Descarte e
      // Movimentacoes e remove o grupo de Produtos. Exige confirmação
      // remota ANTES de qualquer alteração local.
      if (actionType === 'descarte' && REMOTE_WRITES_ENABLED) {
        const response = await descartarLoteMake({
          groupKey: target.groupKey || targetKey,
          productId: target.id || target.productId,
          dataValidade: target.dataValidade,
          lote: target.lote,
          quantidade: qty,
          motivo: notes || 'Produto vencido bloqueado para venda',
          responsavel: 'Dona Célia',
        });

        if (!confirmRemoteWrite(response)) return false;
      } else if (!REMOTE_WRITES_ENABLED) {
        addToast('Modo demonstração: movimentação aplicada apenas nesta sessão.', 'info');
      } else {
        // Não existe rota Make dedicada para baixa de estoque por
        // venda/self-service. Tentamos registrar em Movimentacoes via
        // MOVIMENTACAO_ESTOQUE; se o cenário não existir, o aviso deixa
        // claro que o registro ficou apenas nesta sessão.
        const remoteMov = await registrarMovimentacaoMake({
          ...mov,
          productId: target.id || target.productId,
          dataValidade: target.dataValidade,
          groupKey: target.groupKey || targetKey,
        });
        if (!remoteMov?.success) {
          addToast(
            `Movimentação "${actionLabels[actionType]}" registrada apenas nesta sessão — o Make não confirmou a gravação na aba Movimentacoes.`,
            'info'
          );
        }
      }

      pushSnapshot();
      setProducts((prev) =>
        prev.map((p) => {
          if (getProductKey(p) === targetKey) {
            const updated = { ...p };
            if (actionType === 'venda_normal' || actionType === 'venda_promocional') {
              updated.quantidadeEmExposicao = Math.max(0, (p.quantidadeEmExposicao || 0) - qty);
              updated.quantidadeVendida = (p.quantidadeVendida || 0) + qty;
            } else if (actionType === 'self_service_transfer') {
              updated.quantidadeEmExposicao = Math.max(0, (p.quantidadeEmExposicao || 0) - qty);
              updated.quantidadeNoSelfService = (p.quantidadeNoSelfService || 0) + qty;
            } else if (actionType === 'utilizacao_self_service') {
              updated.quantidadeNoSelfService = Math.max(0, (p.quantidadeNoSelfService || 0) - qty);
              updated.quantidadeUtilizadaSelfService = (p.quantidadeUtilizadaSelfService || 0) + qty;
            } else if (actionType === 'descarte') {
              if ((p.quantidadeEmExposicao || 0) >= qty) {
                updated.quantidadeEmExposicao -= qty;
              } else {
                const rem = qty - (p.quantidadeEmExposicao || 0);
                updated.quantidadeEmExposicao = 0;
                updated.quantidadeNoSelfService = Math.max(0, (p.quantidadeNoSelfService || 0) - rem);
              }
              updated.quantidadeDescartada = (p.quantidadeDescartada || 0) + qty;
            }
            return updated;
          }
          return p;
        })
      );

      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);

      addToast(
        `Movimentação registrada: ${actionLabels[actionType] || actionType} (${qty} un.)`,
        actionType === 'descarte' ? 'info' : 'success'
      );
      return true;
    },
    [products, pushSnapshot, confirmRemoteWrite, addToast]
  );

  // 5. Cadastrar Novo Lote com Regra de Consolidação (Soma de Estoque se mesmo nome e validade)
  const createNewLot = useCallback(
    async (newLotData) => {
      const normalizedName = newLotData.nome.trim().toLowerCase();
      const targetValidity = newLotData.dataValidade;
      const additionalQty = Number(newLotData.quantidadeInicial) || 1;
      const newLotCode = newLotData.lote.trim();

      // Persiste primeiro no Make/Sheets; só atualiza a tela após confirmação.
      const makeRes = await cadastrarLoteMake({
        ...newLotData,
        marca: newLotData.marca || 'Carrefort',
        responsavel: 'Dona Célia',
      });
      if (!confirmRemoteWrite(makeRes)) return false;

      pushSnapshot();

      // Verifica se já existe um item com o mesmo nome e mesma data de validade
      const existingIndex = products.findIndex(
        (p) => p.nome.trim().toLowerCase() === normalizedName && p.dataValidade === targetValidity
      );

      if (existingIndex !== -1) {
        // REGRA DE CONSOLIDAÇÃO: Soma estoque ao produto existente e anexa o código de lote
        const existing = products[existingIndex];
        const combinedLotes = existing.lote.includes(newLotCode)
          ? existing.lote
          : `${existing.lote} / ${newLotCode}`;

        const updatedProduct = {
          ...existing,
          quantidadeInicial: (existing.quantidadeInicial || 0) + additionalQty,
          quantidadeEmExposicao: (existing.quantidadeEmExposicao || 0) + additionalQty,
          lote: combinedLotes,
          justAdded: true,
        };

        setProducts((prev) => {
          const next = [...prev];
          next[existingIndex] = updatedProduct;
          return sortFefo(next);
        });

        const mov = {
          produtoId: existing.id,
          produtoNome: existing.nome,
          lote: newLotCode,
          tipo: 'cadastro_lote',
          quantidade: additionalQty,
          precoUnitario: existing.precoAtual,
          precoOriginal: existing.precoOriginal,
          responsavel: 'Dona Célia',
          impactoTipo: 'positivo',
          impactoTexto: `+ R$ ${(additionalQty * existing.precoOriginal).toFixed(2).replace('.', ',')} entrada`,
          observacoes: `Lote consolidado ao estoque existente (${targetValidity}). +${additionalQty} un. adicionadas (Novo saldo: ${updatedProduct.quantidadeEmExposicao} un.).`,
        };

        const res = await apiService.recordMovement(mov);
        setMovements((prev) => [res.movement, ...prev]);

        addToast(
          `Estoque consolidado: +${additionalQty} un. adicionadas a "${existing.nome}" (${updatedProduct.quantidadeEmExposicao} un. total)`,
          'success'
        );

        setTimeout(() => {
          setProducts((prev) =>
            prev.map((p) => (getProductKey(p) === getProductKey(existing) ? { ...p, justAdded: false } : p))
          );
        }, 1600);

        return true;
      }

      // NÃO EXISTE: Cria novo produto mantendo ordenação FEFO
      const newId = `${newLotData.categoria.slice(0, 3).toUpperCase()}-${Date.now().toString().slice(-4)}`;
      const numPrecoOriginal = Number(newLotData.precoOriginal);
      const numDesconto = Number(newLotData.descontoInicial || 0);
      const numPrecoAtual = Number((numPrecoOriginal * (1 - numDesconto / 100)).toFixed(2));

      const formattedLot = withGroupKey({
        id: newId,
        nome: newLotData.nome.trim(),
        marca: newLotData.marca || 'Carrefort',
        categoria: newLotData.categoria,
        lote: newLotCode,
        quantidadeInicial: additionalQty,
        quantidadeEmExposicao: additionalQty,
        quantidadeNoSelfService: 0,
        quantidadeVendida: 0,
        quantidadeDoada: 0,
        quantidadeDescartada: 0,
        quantidadeUtilizadaSelfService: 0,
        dataExposicao: newLotData.dataExposicao || getTodaySaoPaulo(),
        dataValidade: targetValidity,
        precoOriginal: numPrecoOriginal,
        precoMinimo: Number(newLotData.precoMinimo || numPrecoOriginal * 0.4),
        precoAtual: numPrecoAtual,
        descontoPercentual: numDesconto,
        sugestaoIA: null,
        imagemUrl:
          newLotData.imagemUrl ||
          'https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=600&q=80',
        justAdded: true,
      });

      // Sugestão local só é gerada em modo demonstração; em produção a
      // recomendação deve vir do Gemini via rota ANALISAR_ESTOQUE do Make.
      if (!REMOTE_WRITES_ENABLED && isEligibleForAi(formattedLot)) {
        formattedLot.sugestaoIA = apiService.generateLocalAiSuggestion(formattedLot);
      }

      setProducts((prev) => sortFefo([formattedLot, ...prev]));

      const mov = {
        produtoId: formattedLot.id,
        produtoNome: formattedLot.nome,
        lote: formattedLot.lote,
        tipo: 'cadastro_lote',
        quantidade: additionalQty,
        precoUnitario: formattedLot.precoAtual,
        precoOriginal: formattedLot.precoOriginal,
        responsavel: 'Dona Célia',
        impactoTipo: 'positivo',
        impactoTexto: `+ R$ ${(additionalQty * formattedLot.precoOriginal).toFixed(2).replace('.', ',')} entrada`,
        observacoes: `Novo lote ${formattedLot.lote} cadastrado e colocado em exposição.`,
      };

      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);

      addToast(
        `Lote ${formattedLot.lote} cadastrado com sucesso (${additionalQty} un.)`,
        'success'
      );

      setTimeout(() => {
        setProducts((prev) =>
          prev.map((p) => (getProductKey(p) === getProductKey(formattedLot) ? { ...p, justAdded: false } : p))
        );
      }, 1600);

      return true;
    },
    [products, pushSnapshot, confirmRemoteWrite, addToast]
  );

  // 6. Rodar Análise com IA (Chama ANALISAR_ESTOQUE no Make/Gemini)
  const runAiSimulation = useCallback(
    async (targetProductIds = []) => {
      setAiSimulationLoading(true);
      addToast('Conectando ao Make.com e consultando Gemini AI para análise de preços...', 'info');

      try {
        const selected = Array.isArray(targetProductIds) ? targetProductIds : [];
        const eligible = products.filter((p) => {
          const selectedMatch =
            selected.length === 0 ||
            selected.includes(p.id) ||
            selected.includes(getProductKey(p));
          return selectedMatch && isEligibleForAi(p);
        });
        // productIds deve ser único: o mesmo produto pode ter vários lotes.
        const productIdsToAnalyze = [...new Set(eligible.map((p) => p.id || p.productId).filter(Boolean))];

        if (REMOTE_WRITES_ENABLED && productIdsToAnalyze.length === 0) {
          addToast('Nenhum lote elegível para análise (janela de 0–7 dias com estoque).', 'info');
          return;
        }

        const response = await analisarEstoqueMake(productIdsToAnalyze);

        if (REMOTE_WRITES_ENABLED && !response?.success) {
          addToast(
            `Análise de IA falhou: ${response?.error || 'o Make não respondeu'}. Os dados anteriores foram mantidos.`,
            'error'
          );
          return;
        }

        let newSuggestionsCount = 0;
        const remoteMapped = apiService.applyRemoteAiResults(products, response);
        if (remoteMapped.applied > 0) {
          newSuggestionsCount = remoteMapped.applied;
          setProducts(remoteMapped.products);
          addToast(
            `Análise concluída: ${newSuggestionsCount} sugestão(ões) da IA aplicadas aos lotes.`,
            'success'
          );
        } else if (REMOTE_WRITES_ENABLED) {
          // O Make pode processar a IA de forma assíncrona e gravar as
          // sugestões na aba SugestoesIA depois da resposta. Atualizamos
          // os dados compartilhados para refletir o que já estiver gravado.
          addToast(
            response?.accepted
              ? 'Análise enviada ao Make/Gemini. As sugestões aparecerão na planilha em instantes — atualize os dados.'
              : 'Análise concluída sem novas sugestões para os lotes elegíveis.',
            'info'
          );
          refreshData();
        } else {
          // Modo demonstração: gera sugestões locais explícitas.
          setProducts((prev) =>
            prev.map((p) => {
              const shouldAnalyze = eligible.some((item) => getProductKey(item) === getProductKey(p));
              if (shouldAnalyze && (!p.sugestaoIA || p.sugestaoIA.status === 'PENDING')) {
                const sug = apiService.generateLocalAiSuggestion(p);
                if (sug) newSuggestionsCount++;
                return { ...p, sugestaoIA: sug };
              }
              return p;
            })
          );
          addToast(
            `Análise de IA (demonstração) concluída: ${newSuggestionsCount} sugestões locais geradas.`,
            'success'
          );
        }
      } catch (err) {
        console.warn('[FreshFlow] Erro na análise com IA:', err);
        addToast('Falha na análise de IA. Tente novamente.', 'error');
      } finally {
        setAiSimulationLoading(false);
      }
    },
    [products, addToast, refreshData]
  );

  // Produtos filtrados apenas por categoria e busca (SEM filtro de urgência, para os chips)
  const productsForUrgencyCount = useMemo(() => {
    let result = [...products];

    if (categoryFilter !== 'Todas') {
      result = result.filter((p) => (p.categoria || '').toLowerCase() === categoryFilter.toLowerCase());
    }

    if (searchQuery.trim() !== '') {
      const q = searchQuery.toLowerCase().trim().replace(/\s+/g, ' ');
      result = result.filter((p) => {
        const meta = getUrgencyMetadata(calculateDaysRemaining(p.dataValidade));
        const haystack = [
          p.nome,
          p.produtoNome,
          p.marca,
          p.categoria,
          p.lote,
          p.id,
          p.productId,
          p.groupKey,
          meta.label,
          meta.key,
          p.sugestaoIA?.justificativa,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      });
    }

    return result;
  }, [products, categoryFilter, searchQuery]);

  // Produtos filtrados e ordenados (com filtro de urgência aplicado)
  const filteredProducts = useMemo(() => {
    let result = [...productsForUrgencyCount];

    if (urgencyFilter !== 'Todos') {
      result = result.filter((p) => {
        const days = calculateDaysRemaining(p.dataValidade);
        if (urgencyFilter === 'Vencido') return days < 0;
        if (urgencyFilter === 'Vence Hoje') return days === 0;
        if (urgencyFilter === 'Vence Hoje/Amanhã') return days === 0 || days === 1;
        if (urgencyFilter === 'Próximo') return days >= 1 && days <= 7;
        if (urgencyFilter === 'Atenção') return days >= 8 && days <= 15;
        if (urgencyFilter === 'Normal' || urgencyFilter === 'No Prazo') return days > 15;
        return true;
      });
    }

    return sortFefo(result);
  }, [productsForUrgencyCount, urgencyFilter]);

  // Indicadores do Dashboard
  const kpis = useMemo(() => {
    return calculateDashboardKpis(products, movements);
  }, [products, movements]);

  // Série diária de recuperação/descarte derivada das movimentações reais
  const dailyWaste = useMemo(() => buildDailyWasteSeries(movements), [movements]);

  return {
    products,
    filteredProducts,
    productsForUrgencyCount,
    movements,
    loading,
    refreshing,
    dataSource,
    dataError,
    isDemoMode: dataSource === 'mock',
    activeTab,
    setActiveTab,
    categoryFilter,
    setCategoryFilter,
    searchQuery,
    setSearchQuery,
    urgencyFilter,
    setUrgencyFilter,
    isLotModalOpen,
    setIsLotModalOpen,
    destinationModalItem,
    setDestinationModalItem,
    customPriceModalItem,
    setCustomPriceModalItem,
    aiSimulationLoading,
    toasts,
    removeToast,
    kpis,
    dailyWaste,
    refreshData,
    acceptAiSuggestion,
    rejectAiSuggestion,
    customizePrice,
    registerDestination,
    createNewLot,
    runAiSimulation,
    undoLastAction,
  };
}
