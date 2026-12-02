# Arquitetura de Automação e Dados — Make.com & Google Sheets

## 1. Visão Geral da Arquitetura

O **FreshFlow** utiliza um **cenário unificado no Make.com** (com Webhook único e `Router` por `tipo_operacao`) como camada de orquestração entre a interface administrativa (React), o armazenamento estruturado (**Google Sheets**) e o motor de inteligência artificial (**Google Gemini AI**).

A IA atua exclusivamente como **assistente de recomendação** (`status: PENDING`). Nenhuma alteração de preço ou baixa de estoque ocorre sem ação explícita da gerente de setor (Dona Célia).

```text
                                      ┌── Rota 1 (ANALISAR_ESTOQUE) ──> [Produtos] → [FEFO + Gemini] → [SugestoesIA]
                                      │
[React Admin] ──(Webhook Único)──> [Router] ──┼── Rota 2 (DECISAO_PRECO) ─────> [Validação] → [Produtos + SugestoesIA + Movimentacoes]
                                      │
                                      ├── Rota 3 (CADASTRAR_LOTE) ────> [Busca Nome+Validade] → [Soma ou Cria em Produtos + Movimentacoes]
                                      │
                                      ├── Rota 4 (DESCARTAR_LOTE) ────> [Grava em Descarte + Movimentacoes] → [Remove de Produtos]
                                      │
                                      └── Fallback (Operação inválida) ──> [HTTP 400]
```

![Arquitetura Make](../design/make-arquitetura.png)
---

## 2. Estrutura de Dados (Google Sheets)

A planilha operacional é composta por **quatro abas principais** (`Produtos`, `SugestoesIA`, `Movimentacoes` e `Descarte`). As datas civis seguem o padrão ISO `YYYY-MM-DD` (fuso `America/Sao_Paulo`), gravadas com `Value input option = RAW` no Make para evitar conversão automática de formato pelo Google Sheets, e os valores monetários são armazenados como números decimais em BRL.

### 2.1 Aba `Produtos`
Cada linha representa um grupo operacional único identificado pela chave composta **`productId` + `dataValidade`** (`groupKey`, ex.: `["PAD-001","2026-11-24"]`).

| Coluna | Tipo | Obrigatória | Descrição |
| :--- | :--- | :---: | :--- |
| `groupKey` | Texto único | Sim | Chave única derivada de `productId` + `dataValidade`. |
| `productId` | Texto | Sim | Identificador estável do produto no catálogo (ex.: `PAD-001`). |
| `nome` | Texto | Sim | Nome do produto exibido na interface e enviado à IA. |
| `categoria` | Enum | Sim | `Padaria`, `Frios e Laticínios` ou `Hortifrúti`. |
| `marca` | Texto | Não | Fabricante ou marca própria. |
| `dataValidade` | Data ISO | Sim | Data de vencimento do lote/grupo (`YYYY-MM-DD`). |
| `lotes` | JSON Array | Não | Lista opcional de rastreabilidade (ex.: `["LOTE-PAD-001"]`). |
| `unidade` | Texto | Sim | Unidade de medida (`un`, `kg`, `g`). |
| `quantidadeEmExposicao` | Número >= 0 | Sim | Saldo disponível na área de vendas. |
| `quantidadeNoSelfService` | Número >= 0 | Sim | Saldo transferido para consumo interno/self-service. |
| `precoOriginal` | Número > 0 | Sim | Preço base utilizado para cálculo de desconto. |
| `precoAtual` | Número > 0 | Sim | Preço vigente em gôndola. |
| `precoMinimo` | Número >= 0 | Sim | Piso comercial permitido para o produto. |
| `versao` | Inteiro >= 1 | Sim | Controle de revisão incrementado a cada alteração de saldo ou preço. |
| `atualizadoEm` | Timestamp ISO | Sim | Data e hora da última atualização. |

### 2.2 Aba `SugestoesIA`
Armazena as recomendações geradas pelo Gemini e o histórico de aprovação. Existe no máximo uma sugestão `PENDING` ativa por `groupKey`.

| Coluna | Tipo | Obrigatória | Descrição |
| :--- | :--- | :---: | :--- |
| `suggestionId` | Texto único | Sim | ID único da sugestão gerado pelo Make. |
| `requestId` | Texto | Sim | ID da execução que originou a análise. |
| `groupKey` | Texto (FK) | Sim | Referência ao grupo em `Produtos`. |
| `productId` | Texto | Sim | Código do produto para conferência. |
| `dataValidade` | Data ISO | Sim | Validade do grupo analisado. |
| `versaoProduto` | Inteiro | Sim | Versão do produto no momento da análise (evita aplicar preço em saldo desatualizado). |
| `suggestedPrice` | Número > 0 | Sim | Preço promocional sugerido pela IA. |
| `discountPercent` | Número (0–70) | Sim | Percentual de desconto calculado sobre `precoOriginal`. |
| `reason` | Texto | Sim | Justificativa objetiva gerada pela IA. |
| `urgency` | Enum | Sim | `VENCE_HOJE`, `PROXIMO_DO_VENCIMENTO`, `ATENCAO` ou `NORMAL`. |
| `status` | Enum | Sim | `PENDING`, `APPROVED`, `REJECTED` ou `INVALIDATED`. |
| `provedor` / `modelo` | Texto | Sim | Provedor utilizado (`GEMINI`) e identificador do modelo. |
| `decisionId` | Texto | Pós-decisão | Correlação com o registro na aba `Movimentacoes`. |
| `acaoDecisao` | Enum | Pós-decisão | `ACEITAR`, `REJEITAR` ou `PERSONALIZAR`. |
| `precoFinal` | Número > 0 | Pós-decisão | Preço efetivamente aplicado ou mantido. |
| `decididoPor` | Texto | Pós-decisão | Operador responsável pela decisão (ex.: `Dona Célia`). |
| `decididoEm` | Timestamp ISO | Pós-decisão | Data/hora da decisão. |

### 2.3 Aba `Movimentacoes`
Trilha de auditoria imutável para decisões de preço e movimentações físicas de estoque.

| Coluna | Tipo | Descrição |
| :--- | :--- | :--- |
| `movementId` | Texto (PK) | Identificador único do evento de auditoria. |
| `decisionId` | Texto | Chave de idempotência para evitar duplicidade em retentativas de decisão. |
| `suggestionId` | Texto (FK) | Referência à sugestão avaliada (quando aplicável). |
| `groupKey` / `productId` | Texto | Identificação do produto e grupo afetado. |
| `tipo` | Enum | `preco_alterado_ia`, `preco_personalizado`, `sugestao_rejeitada`, `venda_normal`, `venda_promocional`, `transferencia_self_service`, `utilizacao_self_service`, `doacao` ou `descarte`. |
| `quantidade` | Número >= 0 | Quantidade movimentada (`0` para eventos apenas de alteração de preço). |
| `precoAnterior` / `precoFinal` | Número > 0 | Histórico de valores antes e depois da ação. |
| `responsavel` | Texto | Usuário que executou a ação. |
| `dataHora` | Timestamp ISO | Momento exato do registro. |

### 2.4 Aba `Descarte`
Registra os lotes removidos da área de vendas por vencimento ou perda operacional antes da exclusão da linha ativa na aba `Produtos`.

| Coluna | Tipo | Obrigatória | Descrição |
| :--- | :--- | :---: | :--- |
| `descarteId` | Texto (PK) | Sim | Identificador único do registro de descarte. |
| `groupKey` | Texto | Sim | Chave do grupo descartado (`productId` + `dataValidade`). |
| `productId` | Texto | Sim | Código identificador do produto. |
| `nome` | Texto | Sim | Nome do produto descartado. |
| `categoria` | Enum | Sim | `Padaria`, `Frios e Laticínios` ou `Hortifrúti`. |
| `lote` | Texto | Não | Código(s) do(s) lote(s) descartado(s). |
| `dataValidade` | Data ISO | Sim | Data de validade do item descartado (`YYYY-MM-DD`). |
| `quantidadeDescartada` | Número > 0 | Sim | Quantidade total retirada de exposição. |
| `precoOriginal` | Número > 0 | Sim | Preço unitário original para cálculo de perda. |
| `valorPerdaTotal` | Número > 0 | Sim | Prejuízo financeiro total (`precoOriginal * quantidadeDescartada`). |
| `motivo` | Texto | Sim | Justificativa do descarte (ex.: `Produto vencido bloqueado para venda`). |
| `responsavel` | Texto | Sim | Operador que registrou a baixa (ex.: `Dona Célia`). |
| `dataDescarte` | Timestamp ISO | Sim | Data e hora da operação de descarte. |
---

## 3. Regras de Negócio e Validações Determinísticas

Antes de acionar a IA ou persistir qualquer alteração, o Make aplica validações determinísticas:

1. **Cálculo de Validade e Elegibilidade (FEFO):**
   * `diasRestantes = dataValidade - dataReferencia` (cálculo por data civil, ignorando horas).
   * **< 0 dias (`VENCIDO`):** Bloqueado para venda e para sugestões de IA. Permite apenas descarte.
   * **0 a 7 dias (`VENCE_HOJE` / `PROXIMO_DO_VENCIMENTO`):** Elegível para análise de preço pela IA (desde que possua saldo > 0 e não tenha sugestão `PENDING` ativa).
   * **8 a 15 dias (`ATENCAO`) e > 15 dias (`NORMAL`):** Fora da janela de desconto automático.
2. **Limites Comerciais de Precificação:**
   * Desconto máximo permitido: **70%** sobre o `precoOriginal` (teto de segurança).
   * Piso de preço calculado em centavos: `limiteInferior = max(precoMinimo, ceil(precoOriginal * 0.30))`.
   * Qualquer sugestão da IA ou preço personalizado abaixo do `limiteInferior` ou acima do `precoOriginal` é recusado.
3. **Regras de Estoque e Indicadores:**
   * Decisões de preço (`ACEITAR`, `REJEITAR`, `PERSONALIZAR`) **não alteram o saldo** do produto.
   * `transferencia_self_service` apenas move saldo da exposição para o self-service; a unidade só entra no KPI **Alimentos Recuperados** quando ocorre venda (`venda_normal`/`venda_promocional`), `doacao` ou `utilizacao_self_service`.
   * Itens registrados como `descarte` são contabilizados exclusivamente como perda.

---

## 4. Contratos do Webhook Unificado (Make.com)

Todas as chamadas `POST` são enviadas para a **URL única do Webhook** utilizando o envelope padrão `{ "tipo_operacao": "...", "dados": { ... } }`.

### Rota 1: `ANALISAR_ESTOQUE`
* **Entrada (POST JSON):**
  ```json
  {
    "tipo_operacao": "ANALISAR_ESTOQUE",
    "dados": {
      "requestId": "REQ-20261128-001",
      "productIds": []
    }
  }
  ```
  *(Nota: `productIds` é opcional; quando vazio `[]`, analisa todos os produtos elegíveis da loja).*
* **Fluxo interno:** Lê `Produtos` → calcula `diasRestantes` (com `Error Handler — Resume` para datas inválidas) → normaliza valores numéricos → classifica urgência FEFO e piso em centavos → filtra itens elegíveis (`0 a 7 dias` com saldo `> 0`) sem sugestão `PENDING` ativa → consulta o **Google Gemini AI** (`application/json`) → valida retorno via `Parse JSON` e filtros numéricos → grava em `SugestoesIA` → consolida via `Array aggregator` → retorna HTTP 200.

### Rota 2: `DECISAO_PRECO`
* **Entrada (POST JSON):**
  ```json
  {
    "tipo_operacao": "DECISAO_PRECO",
    "dados": {
      "decisionId": "DEC-20261128-001",
      "suggestionId": "SUG-20261128-001",
      "tipo_action": "PERSONALIZAR",
      "customPrice": 15.00,
      "decididoPor": "Dona Célia"
    }
  }
  ```
  *(Nota: `tipo_action` aceita `ACEITAR`, `REJEITAR` ou `PERSONALIZAR`; `customPrice` é obrigatório apenas quando `tipo_action = PERSONALIZAR`).*
* **Fluxo interno:** Verifica idempotência (`decisionId`) em `Movimentacoes` → busca sugestão `PENDING` e produto ativo → valida validade (`>= hoje`, exceto para `REJEITAR`) e saldo → bifurca por `tipo_action`:
  * `ACEITAR` / `PERSONALIZAR`: Atualiza `precoAtual` e `versao` em `Produtos`, marca `APPROVED` em `SugestoesIA` e registra auditoria em `Movimentacoes`.
  * `REJEITAR`: Mantém `Produtos` inalterado, marca `REJECTED` em `SugestoesIA` e registra `sugestao_rejeitada` em `Movimentacoes`.

### Rota 3: `CADASTRAR_LOTE`
* **Entrada (POST JSON):**
  ```json
  {
    "tipo_operacao": "CADASTRAR_LOTE",
    "dados": {
      "nome": "Pão Francês Artesanal 500g",
      "categoria": "Padaria",
      "lote": "LOTE-PAD-031",
      "quantidadeInicial": 40,
      "dataExposicao": "2026-11-28",
      "dataValidade": "2026-11-29",
      "precoOriginal": 10.00,
      "descontoInicial": 0,
      "responsavel": "Dona Célia"
    }
  }
  ```
* **Fluxo interno:** Normaliza nome (`lower(trim(nome))`) e data (`YYYY-MM-DD`) e verifica na aba `Produtos` se já existe item com **mesmo nome e mesma validade**:
  * **Se existir:** Soma `quantidadeInicial` em `quantidadeEmExposicao`, anexa o código de lote no array `lotes`, incrementa `versao`, registra `entrada_lote` em `Movimentacoes` e retorna HTTP 200 (`QUANTIDADE_SOMADA`).
  * **Se não existir:** Cria nova linha em `Produtos` (`RAW`), registra `cadastro_lote` em `Movimentacoes` e retorna HTTP 201 (`NOVO_LOTE_CRIADO`).

### Rota 4: `DESCARTAR_LOTE`
* **Entrada (POST JSON):**
  ```json
  {
    "tipo_operacao": "DESCARTAR_LOTE",
    "dados": {
      "groupKey": "[\"PAD-014\",\"2026-11-16\"]",
      "productId": "PAD-014",
      "lote": "LOTE-PAD-014",
      "quantidade": 4,
      "motivo": "Produto vencido bloqueado para venda",
      "responsavel": "Dona Célia"
    }
  }
  ```
* **Fluxo interno:** Localiza o item em `Produtos` → grava registro de perda na aba `Descarte` → grava evento `descarte` em `Movimentacoes` → remove a linha de `Produtos` (`Delete a Row`) → retorna HTTP 200 (`status: "CONCLUIDO"`).

---

## 5. Status Atual da Implementação e Próximos Passos

### Concluído (Make.com + Google Sheets + Gemini)
* **Cenário Unificado:** Webhook único com `Router` principal e sub-routers configurados para todas as 4 operações (`ANALISAR_ESTOQUE`, `DECISAO_PRECO`, `CADASTRAR_LOTE`, `DESCARTAR_LOTE`) e rota Fallback HTTP 400.
* **Núcleo de IA e Regras FEFO:** Integração ativa com **Google Gemini AI** (`application/json`), tratamento de erros de data (`Resume`), normalização numérica (`parseNumber`) e validação comercial em centavos.
* **Persistência em Planilha:** Abas `Produtos`, `SugestoesIA`, `Movimentacoes` e `Descarte` conectadas com gravação `RAW`, soma automática de lotes idênticos e idempotência por `decisionId`.

### Pendências para Integração Final (Tech Lead & AI Builder)
* [ X ] Criar as abas `SugestoesIA` e `Movimentacoes` na planilha oficial do Google Sheets conforme o schema da Seção 2.
* [ X ] Configurar a credencial/conexão ativa do **Google Gemini AI** no Make e ativar os módulos de escrita (`Add a Row` / `Update a Row`).
* [ X ] Conectar as URLs dos webhooks gerados no Make às chamadas de serviço do Front-end React (`src/services/api.js`) e validar o alinhamento das faixas de urgência entre UI e automação com a PO.

---

## 6. Cabeçalhos Reais Observados na Planilha (verificado em 30/11/2026)

A planilha de produção usa cabeçalhos em **snake_case pt-BR**, diferentes do schema camelCase da Seção 2. O frontend (`src/utils/sheetsMapper.js`) aceita **ambos** os formatos.

### Aba `Produtos` (53 linhas — 1 linha por lote/grupo)
`id_produto | produto_nome | marca | categoria | lote | quantidadeInicial | quantidadeEmExposicao | quantidadeNoSelfService | quantidadeVendida | quantidadeDescartada | quantidadeUtilizadaSelfService | dataExposicao | dataValidade | precoOriginal | precoMinimo | precoAtual | descontoPercentual | id_iasugestao | sugestaoIA_precoSugerido | sugestaoIA_descontoPercentual | sugestaoIA_justificativa | sugestaoIA_status | atualizadoEm | imagemUrl`

* Chave do grupo: `id_produto` + `dataValidade` (única na planilha — verificado, 0 duplicatas).
* A sugestão vigente também fica **embutida na própria linha** (`id_iasugestao` + `sugestaoIA_*`); a aba `SugestoesIA` é a fonte canônica e tem precedência no merge.
* Datas chegam como `dd/mm/aaaa`; preços como número decimal BRL; percentuais podem chegar como fração (0.3) — o mapper normaliza para pontos percentuais.

### Aba `SugestoesIA` (histórico de sugestões e decisões)
`id_iasugestao | requestId | id_produto | dataValidade | precoSugerido | descontoPercentual | justificativa | urgency | status | criadoEm | provedor | decisionId | acaoDecisao | precoFinal | decididoPor | decididoEm`

* Vínculo com o produto: `id_produto` + `dataValidade` (não existe coluna `groupKey`).
* `status`: `PENDING` | `APPROVED` | `REJECTED` (+ `INVALIDATED`/`NO_SUGGESTION` ignorados).

### Aba `Movimentacoes`
`id_movimentacao | id_produto | produto_nome | lote | tipo | quantidade | precoUnitario | precoOriginal | dataHora | responsavel | impactoTipo | impactoTexto | observacoes | decisionId | suggestionId | dataValidade | precoFinal | acaoDecisao`

### Aba `Descarte`
`id_descarte | id_produto | produto_nome | lote | categoria | quantidadeDescartada | precoUnitario | precoOriginal | dataDescarte | responsavel | impactoTipo | valorPerda | observacoes`

* Os mesmos eventos de descarte aparecem nas abas `Movimentacoes` (tipo=`descarte`) e `Descarte`; o frontend deduplica por `id_produto + dataHora + quantidade`.

---

## 7. Operações do Webhook — status real

Envelope: `POST {VITE_MAKE_WEBHOOK_URL}` com `{ "tipo_operacao": "...", "dados": { ... } }`.

| Operação | Direção | Status | Observação |
| :--- | :--- | :--- | :--- |
| ~~`CONSULTAR_DADOS`~~ | leitura | **removida** | A leitura das 4 abas é feita diretamente pelo frontend via endpoint público gviz do Google Sheets (`VITE_GOOGLE_SHEETS_URL`). O Make permanece apenas para operações de escrita. |
| `ANALISAR_ESTOQUE` | escrita/leitura | implementado | `{ requestId, productIds[], loja }` → grava em `SugestoesIA`. Resposta pode ser `accepted` (assíncrono) ou trazer `results/sugestoes` aplicáveis. |
| `DECISAO_PRECO` | escrita | implementado | `{ decisionId, suggestionId, tipo_action: ACEITAR\|REJEITAR\|PERSONALIZAR, customPrice?, productId?, dataValidade?, groupKey?, decididoPor }`. O frontend agora envia `productId`/`dataValidade`/`groupKey` como correlação extra. |
| `CADASTRAR_LOTE` | escrita | implementado | `{ nome, categoria, lote, quantidadeInicial, dataExposicao, dataValidade, precoOriginal, descontoInicial, marca?, responsavel }`. Make decide soma (`QUANTIDADE_SOMADA`) ou novo lote (`NOVO_LOTE_CRIADO`). |
| `DESCARTAR_LOTE` | escrita | implementado | `{ groupKey, productId, dataValidade?, lote, quantidade, motivo, responsavel }` → grava `Descarte` + `Movimentacoes` e **remove a linha inteira do grupo em `Produtos`**. |
| `MOVIMENTACAO_ESTOQUE` | escrita | **a configurar** | Usada para registrar destinos operacionais (venda normal/promocional, transferência e utilização self-service), que **não possuem rota dedicada**. Payload: campos da movimentação + `movementId`, `dataHora`, `responsavel`, `loja`. Deve inserir uma linha em `Movimentacoes` **e atualizar as quantidades do grupo em `Produtos`** — caso contrário a baixa de estoque não persiste e o frontend avisa que o registro ficou só na sessão. |

### Limitações conhecidas do cenário Make atual

1. **Baixa parcial de estoque não persiste**: `DESCARTAR_LOTE` remove o grupo inteiro de `Produtos` (comportamento documentado na Rota 4). Se a gerente descartar menos que o saldo total, a planilha apagará o lote completo — recomenda-se alinhar com o time do Make se baixa parcial for necessária.
2. **Vendas e self-service não atualizam `Produtos`** até que a rota `MOVIMENTACAO_ESTOQUE` seja criada com escrita de estoque. Hoje essas ações são aplicadas só em memória com aviso ao usuário.
3. **Decisões exigem sugestão na aba `SugestoesIA`**: produtos com `sugestaoIA_*` embutidos mas sem linha correspondente na aba podem falhar no `DECISAO_PRECO`. O frontend envia `productId`/`dataValidade`/`groupKey` para o Make poder correlacionar; se o cenário não usar esses campos, ajustar o Router para aceitar o fallback.
4. **`precoMinimo` não é coletado no cadastro**: o formulário envia apenas `precoOriginal` + `descontoInicial`. O piso efetivo é `max(precoMinimo da planilha, 30% do preço original)` calculado no frontend e no Make.