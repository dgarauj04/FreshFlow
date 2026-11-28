import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  apiService,
  callMakeWebhook,
  cadastrarLoteMake,
  analisarEstoqueMake,
  enviarDecisaoPrecoMake,
  registrarMovimentacaoMake,
} from '../services/api';
import {
  calculateDaysRemaining,
  sortFefo,
  validatePromoPrice,
  isActionAllowed,
  REFERENCE_DATE,
  MAX_DISCOUNT_PERCENT,
} from '../utils/rules';
import { calculateDashboardKpis } from '../utils/calculations';

export function useInventory() {
  const [products, setProducts] = useState([]);
  const [movements, setMovements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('dashboard'); // 'dashboard' | 'inventory' | 'movements' | 'offers'

  // Filtros Globais
  const [categoryFilter, setCategoryFilter] = useState('Todas'); // 'Todas' | 'Padaria' | 'Frios e Laticínios' | 'Hortifrúti'
  const [searchQuery, setSearchQuery] = useState('');
  const [urgencyFilter, setUrgencyFilter] = useState('Todos'); // 'Todos' | 'Vencido' | 'Vence Hoje/Amanhã' | 'Próximo' | 'Monitoramento' | 'No Prazo'

  // Modais e Feedback
  const [isLotModalOpen, setIsLotModalOpen] = useState(false);
  const [destinationModalItem, setDestinationModalItem] = useState(null);
  const [customPriceModalItem, setCustomPriceModalItem] = useState(null);
  const [aiSimulationLoading, setAiSimulationLoading] = useState(false);
  const [toasts, setToasts] = useState([]);

  // Histórico de snapshot para "Desfazer"
  const [historySnapshots, setHistorySnapshots] = useState([]);

  // Inicialização de dados
  useEffect(() => {
    async function loadData() {
      setLoading(true);
      const prods = await apiService.getProducts();
      const movs = await apiService.getMovements();
      setProducts(prods);
      setMovements(movs);
      setLoading(false);
    }
    loadData();
  }, []);

  // Sistema de Toasts
  const addToast = useCallback((message, type = 'info', undoAction = null) => {
    const id = Date.now().toString() + Math.random().toString(36).substring(2, 6);
    const newToast = { id, message, type, undoAction };
    setToasts((prev) => [...prev, newToast]);

    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5500);
  }, []);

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

  // 1. Aceitar sugestão da IA (1 clique) -> Envia "ACEITAR" ao Make
  const acceptAiSuggestion = useCallback(
    async (productId) => {
      const target = products.find((p) => p.id === productId);
      if (!target || !target.sugestaoIA) return;

      pushSnapshot();
      const suggestedPrice = Number(target.sugestaoIA.precoSugerido);
      const discount = Number(target.sugestaoIA.descontoPercentual || target.sugestaoIA.descontoSugerido || 0);
      const available = (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0);
      const potentialRecovery = available * suggestedPrice;
      const suggestionId = target.sugestaoIA.suggestionId || target.sugestaoIA.id;

      // Dispara decisão para o Make.com em segundo plano
      enviarDecisaoPrecoMake({
        decisionId: `DESC-${Date.now()}`,
        suggestionId,
        action: 'ACEITAR',
        customPrice: suggestedPrice,
        decididoPor: 'Dona Célia',
      }).catch((err) => console.warn('[FreshFlow] Erro ao enviar aceitação para o Make:', err));

      setProducts((prev) =>
        prev.map((p) => {
          if (p.id === productId) {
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

      // Registra movimentação de auditoria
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

      addToast(
        `Sugestão da IA aplicada: R$ ${suggestedPrice.toFixed(2).replace('.', ',')} (${discount}% off) · Item disponível na Vitrine`,
        'success',
        undoLastAction
      );

      setTimeout(() => {
        setProducts((prev) =>
          prev.map((p) => (p.id === productId ? { ...p, justApproved: false } : p))
        );
      }, 1500);
    },
    [products, pushSnapshot, undoLastAction, addToast]
  );

  // 2. Rejeitar sugestão da IA -> Envia "REJEITAR" ao Make
  const rejectAiSuggestion = useCallback(
    async (productId) => {
      const target = products.find((p) => p.id === productId);
      if (!target || !target.sugestaoIA) return;

      pushSnapshot();
      const suggestionId = target.sugestaoIA.suggestionId || target.sugestaoIA.id;

      // Dispara rejeição para o Make.com em segundo plano
      enviarDecisaoPrecoMake({
        decisionId: `DESC-${Date.now()}`,
        suggestionId,
        action: 'REJEITAR',
        decididoPor: 'Dona Célia',
      }).catch((err) => console.warn('[FreshFlow] Erro ao enviar rejeição para o Make:', err));

      setProducts((prev) =>
        prev.map((p) => {
          if (p.id === productId) {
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

      addToast(
        `Sugestão descartada. Preço mantido em R$ ${target.precoOriginal.toFixed(2).replace('.', ',')}`,
        'info',
        undoLastAction
      );
    },
    [products, pushSnapshot, undoLastAction, addToast]
  );

  // 3. Personalizar Preço -> Validação estrita e envio de "PERSONALIZAR" ao Make
  const customizePrice = useCallback(
    async (productId, customPrice) => {
      const target = products.find((p) => p.id === productId);
      if (!target) return false;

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

      pushSnapshot();
      const finalPrice = validation.calculatedPrice;
      const discount = validation.discountPercent;
      const available = (target.quantidadeEmExposicao || 0) + (target.quantidadeNoSelfService || 0);
      const potentialRecovery = available * finalPrice;
      const suggestionId = target.sugestaoIA?.suggestionId || target.sugestaoIA?.id;

      // Dispara personalização para o Make.com
      enviarDecisaoPrecoMake({
        decisionId: `DESC-${Date.now()}`,
        suggestionId,
        action: 'PERSONALIZAR',
        customPrice: finalPrice,
        decididoPor: 'Dona Célia',
      }).catch((err) => console.warn('[FreshFlow] Erro ao enviar preço personalizado para o Make:', err));

      setProducts((prev) =>
        prev.map((p) => {
          if (p.id === productId) {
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

      addToast(
        `Preço personalizado aplicado: R$ ${finalPrice.toFixed(2).replace('.', ',')} (${discount}% off) · Publicado na Vitrine`,
        'success',
        undoLastAction
      );

      setTimeout(() => {
        setProducts((prev) =>
          prev.map((p) => (p.id === productId ? { ...p, justApproved: false } : p))
        );
      }, 1500);

      return true;
    },
    [products, pushSnapshot, undoLastAction, addToast]
  );

  // 4. Registrar Destino Operacional (Descarte, Venda Normal, Venda Promocional, Self-Service)
  const registerDestination = useCallback(
    async (productId, actionType, quantity, notes = '') => {
      const target = products.find((p) => p.id === productId);
      if (!target) return false;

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

      pushSnapshot();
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

      setProducts((prev) =>
        prev.map((p) => {
          if (p.id === productId) {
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
            } else if (actionType === 'doacao') {
              updated.quantidadeEmExposicao = Math.max(0, (p.quantidadeEmExposicao || 0) - qty);
              updated.quantidadeDoada = (p.quantidadeDoada || 0) + qty;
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

      const actionLabels = {
        venda_normal: 'Venda Normal',
        venda_promocional: 'Venda Promocional',
        self_service_transfer: 'Transferência para Self-Service',
        utilizacao_self_service: 'Utilização Efetiva no Self-Service',
        doacao: 'Doação',
        descarte: 'Descarte Sanitário',
      };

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

      // Para DESCARTE: dispara DESCARTAR_LOTE no Make e remove produto se saldo zerado
      if (actionType === 'descarte') {
        const groupKey = JSON.stringify([target.id, target.dataValidade]);

        // Dispara em segundo plano — não bloqueia a UI
        callMakeWebhook('DESCARTAR_LOTE', {
          groupKey,
          productId: target.id,
          lote: target.lote,
          quantidade: qty,
          motivo: 'Descarte operacional',
          responsavel: 'Dona Célia',
        })
          .then((response) => {
            // Remove o produto da lista se saldo zerado ou Make confirmou conclusão
            const novoSaldo = available - qty;
            if (novoSaldo <= 0 || response?.status === 'CONCLUIDO') {
              setProducts((prev) => prev.filter((p) => p.id !== productId));
            }
          })
          .catch(() => {
            // Silencioso — a rota DESCARTAR_LOTE pode não estar ativa no Make ainda
            // Remove localmente se saldo zerado
            if (available - qty <= 0) {
              setProducts((prev) => prev.filter((p) => p.id !== productId));
            }
          });
      }

      // Dispara registro no Make silenciosamente e salva no histórico local
      const res = await apiService.recordMovement(mov);
      setMovements((prev) => [res.movement, ...prev]);

      addToast(
        `Movimentação registrada: ${actionLabels[actionType] || actionType} (${qty} un.)`,
        actionType === 'descarte' ? 'info' : 'success',
        undoLastAction
      );
      return true;
    },
    [products, pushSnapshot, undoLastAction, addToast]
  );

  // 5. Cadastrar Novo Lote com Regra de Consolidação (Soma de Estoque se mesmo nome e validade)
  const createNewLot = useCallback(
    async (newLotData) => {
      pushSnapshot();

      const normalizedName = newLotData.nome.trim().toLowerCase();
      const targetValidity = newLotData.dataValidade;
      const additionalQty = Number(newLotData.quantidadeInicial) || 1;
      const newLotCode = newLotData.lote.trim();

      // Dispara envio para o Make.com via CADASTRAR_LOTE
      cadastrarLoteMake({
        ...newLotData,
        responsavel: 'Dona Célia',
      }).catch((err) => console.warn('[FreshFlow] Erro ao sincronizar lote com Make:', err));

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
            prev.map((p) => (p.id === existing.id ? { ...p, justAdded: false } : p))
          );
        }, 1600);

        return true;
      }

      // NÃO EXISTE: Cria novo produto mantendo ordenação FEFO
      const newId = `${newLotData.categoria.slice(0, 3).toUpperCase()}-${Date.now().toString().slice(-4)}`;
      const numPrecoOriginal = Number(newLotData.precoOriginal);
      const numDesconto = Number(newLotData.descontoInicial || 0);
      const numPrecoAtual = Number((numPrecoOriginal * (1 - numDesconto / 100)).toFixed(2));

      const formattedLot = {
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
        dataExposicao: newLotData.dataExposicao || REFERENCE_DATE,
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
      };

      // Gera sugestão inicial heurística se estiver na faixa de análise
      const days = calculateDaysRemaining(formattedLot.dataValidade);
      if (days >= 0 && days <= 5) {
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
          prev.map((p) => (p.id === formattedLot.id ? { ...p, justAdded: false } : p))
        );
      }, 1600);

      return true;
    },
    [products, pushSnapshot, addToast]
  );

  // 6. Rodar Análise com IA (Chama ANALISAR_ESTOQUE no Make com fallback seguro)
  const runAiSimulation = useCallback(
    async (targetProductIds = []) => {
      setAiSimulationLoading(true);
      addToast('Conectando ao Make.com e consultando Gemini AI para análise de preços...', 'info');

      try {
        const productIdsToAnalyze =
          Array.isArray(targetProductIds) && targetProductIds.length > 0
            ? targetProductIds
            : products
                .filter((p) => {
                  const d = calculateDaysRemaining(p.dataValidade);
                  const disp = (p.quantidadeEmExposicao || 0) + (p.quantidadeNoSelfService || 0);
                  return d >= 0 && d <= 7 && disp > 0;
                })
                .map((p) => p.id);

        // Chama o Webhook do Make
        const response = await analisarEstoqueMake(productIdsToAnalyze);

        let newSuggestionsCount = 0;

        if (response && response.success && Array.isArray(response.results) && response.results.length > 0) {
          // Processa retorno remoto do Make + Gemini
          const resultsMap = new Map();
          response.results.forEach((item) => {
            const key = item.productId || item.id || item.groupKey;
            if (key) resultsMap.set(key, item);
          });

          setProducts((prev) =>
            prev.map((p) => {
              const remote = resultsMap.get(p.id) || resultsMap.get(p.lote);
              if (remote && remote.status === 'PENDING') {
                newSuggestionsCount++;
                return {
                  ...p,
                  sugestaoIA: {
                    ativo: true,
                    suggestionId: remote.suggestionId || `SUG-${p.id}-${Date.now().toString().slice(-4)}`,
                    precoSugerido: Number(remote.suggestedPrice || remote.precoSugerido),
                    descontoSugerido: Number(remote.discountPercent || remote.descontoSugerido || remote.descontoPercentual),
                    descontoPercentual: Number(remote.discountPercent || remote.descontoSugerido || remote.descontoPercentual),
                    motivo: remote.reason || remote.motivo || remote.justificativa || 'Recomendação gerada por Gemini AI.',
                    justificativa: remote.reason || remote.motivo || remote.justificativa || 'Recomendação gerada por Gemini AI.',
                    urgency: remote.urgency || 'NORMAL',
                    status: 'PENDING',
                  },
                };
              }
              return p;
            })
          );
        } else {
          // Fallback heurístico inteligente local
          setProducts((prev) =>
            prev.map((p) => {
              const d = calculateDaysRemaining(p.dataValidade);
              const disp = (p.quantidadeEmExposicao || 0) + (p.quantidadeNoSelfService || 0);
              const shouldAnalyze =
                productIdsToAnalyze.length === 0 || productIdsToAnalyze.includes(p.id);

              if (shouldAnalyze && d >= 0 && d <= 7 && disp > 0 && (!p.sugestaoIA || p.sugestaoIA.status === 'PENDING')) {
                const sug = apiService.generateLocalAiSuggestion(p);
                if (sug) newSuggestionsCount++;
                return { ...p, sugestaoIA: sug };
              }
              return p;
            })
          );
        }

        addToast(
          `Análise concluída com sucesso! ${newSuggestionsCount} sugestões inteligentes da IA aguardam sua revisão.`,
          'success'
        );
      } catch (err) {
        console.warn('[FreshFlow] Erro na análise com IA:', err);
        addToast('Análise de IA concluída com dados locais seguros.', 'info');
      } finally {
        setAiSimulationLoading(false);
      }
    },
    [products, addToast]
  );

  // Produtos filtrados apenas por categoria e busca (SEM filtro de urgência, para os chips)
  const productsForUrgencyCount = useMemo(() => {
    let result = [...products];

    if (categoryFilter !== 'Todas') {
      result = result.filter((p) => p.categoria.toLowerCase() === categoryFilter.toLowerCase());
    }

    if (searchQuery.trim() !== '') {
      const q = searchQuery.toLowerCase().trim();
      result = result.filter(
        (p) =>
          p.nome.toLowerCase().includes(q) ||
          p.marca.toLowerCase().includes(q) ||
          p.lote.toLowerCase().includes(q)
      );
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
        if (urgencyFilter === 'Vence Hoje/Amanhã') return days === 0 || days === 1;
        if (urgencyFilter === 'Próximo') return days > 1 && days <= 2;
        if (urgencyFilter === 'Monitoramento') return days > 2 && days <= 5;
        if (urgencyFilter === 'No Prazo') return days > 5;
        return true;
      });
    }

    return sortFefo(result);
  }, [productsForUrgencyCount, urgencyFilter]);

  // Indicadores do Dashboard
  const kpis = useMemo(() => {
    return calculateDashboardKpis(products, movements);
  }, [products, movements]);

  return {
    products,
    filteredProducts,
    productsForUrgencyCount,
    movements,
    loading,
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
    acceptAiSuggestion,
    rejectAiSuggestion,
    customizePrice,
    registerDestination,
    createNewLot,
    runAiSimulation,
    undoLastAction,
  };
}
