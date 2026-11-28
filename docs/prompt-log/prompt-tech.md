# 🛠️ Tech Lead: Integração Front-end com Make.com, Google Sheets e Gemini AI

Documentação do trabalho de Tech Lead no FreshFlow: ferramenta, prompt utilizado, objetivo, o que a IA entregou e o que foi corrigido ou implementado.

---

## 👤 Responsável

| Item | Informação |
|---|---|
| **Nome** | Douglas Araujo |
| **Função** | Tech Lead |
| **GitHub** | [@dgarauj04](https://github.com/dgarauj04) |

---

## 🛠️ Ferramentas utilizadas

| Ferramenta | Finalidade |
|---|---|
| **Antigravity** | Geração e revisão do código a partir do prompt |
| **Make.com** | Cenário unificado de automação, acessado por um único webhook |
| **Google Sheets** | Base de dados operacional do projeto |
| **Gemini AI** | Geração das sugestões de preço dentro do cenário do Make |

---

## 🎯 Objetivo do prompt

Integrar a aplicação React ao **cenário unificado do Make.com**, conectando front-end, Google Sheets e Gemini AI por **um único webhook**, sem perder o Design System, o layout semântico nem o **fallback local (`mock.js`)** caso a requisição falhe ou o usuário esteja offline.

O prompt foi pensado para:

- **Centralizar a comunicação com o Make** em `src/services/api.js`, usando uma função única (`callMakeWebhook`) com envelope padronizado `{ tipo_operacao, dados }`, método `POST`, `Content-Type: application/json` e timeout de 20 segundos para aguardar o processamento do Gemini.
- **Configurar a URL por variável de ambiente** (`VITE_MAKE_WEBHOOK_URL`) e expor funções específicas por operação: `CADASTRAR_LOTE`, `ANALISAR_ESTOQUE`, `DECISAO_PRECO` e `MOVIMENTACAO_ESTOQUE`.
- **Corrigir um bug conhecido** no `LotModal.jsx`: a função `handleCategoryChange` referenciava as variáveis inexistentes `marca` e `setMarca`, causando `ReferenceError` ao trocar de categoria.
- **Definir a regra de consolidação de estoque:** ao cadastrar um lote com mesmo nome e mesma validade de um item existente, somar as quantidades em vez de duplicar o produto, mantendo a ordenação FEFO.
- **Ligar o botão "Analisar com IA"** ao fluxo `ANALISAR_ESTOQUE`, com estado de loading e preenchimento de `sugestaoIA` (preço, desconto, motivo e urgência) para cada sugestão pendente retornada.
- **Implementar as 3 decisões da gerente** (Aceitar, Personalizar e Rejeitar) com `decisionId` único, validações de preço no front-end (maior que zero, respeitando preço mínimo e desconto máximo de 70%) e registro no Histórico de Movimentações.
- **Garantir as regras operacionais de estoque:** produtos vencidos só podem ser descartados, e descartes nunca entram em "Alimentos Recuperados" nem em "Desperdício Evitado".
- **Manter a interface em Português do Brasil**, com moeda `R$ 0,00` e datas `DD/MM/AAAA`, e sem erros de console ou variáveis indefinidas.

---

## 📝 Prompt utilizado

> 🔒 **Observação de segurança:** as URLs reais do webhook do Make e da planilha do Google Sheets foram substituídas por placeholders neste README.

<details>
<summary><strong>Clique para expandir o prompt completo</strong></summary>

```markdown

Atue como Tech Lead e Desenvolvedor Front-end Sênior no projeto React + Vite + Tailwind CSS **FreshFlow**.

Preciso integrar a aplicação completa com o nosso cenário unificado do **Make.com + Google Sheets + Gemini AI**, utilizando uma única URL de Webhook:
`https://hook.us2.make.com/2uwhl99ayhvblvkbgkfs6lw0bnmv9thn`

E adicione também a vinculação com banco de dados sheets para mostrar visualmente no projeto:
`https://docs.google.com/spreadsheets/d/1Y1YD8qLEm9_xMtFf_iYCSeBo4_cC9xIFrarDoBM9ZCg/edit?gid=384465718#gid=384465718`

Execute as seguintes atualizações no código mantendo o Design System, o layout semântico e o fallback local (`mock.js`) caso a requisição falhe ou esteja offline:

### 1. Configuração da Camada de API (`src/services/api.js` e `.env`)
- Crie/atualize a variável de ambiente `VITE_MAKE_WEBHOOK_URL=[COLE_AQUI_SUA_URL_DO_WEBHOOK_MAKE]` e use-a como padrão em `src/services/api.js` (com fallback direto para a string da URL caso o `.env` não seja lido).
- Implemente uma função central `callMakeWebhook(tipo_operacao, dados)` que faz `POST` com `Content-Type: application/json`, timeout de 20 segundos (para aguardar o processamento do Gemini) e envia sempre o envelope:
  `{ "tipo_operacao": operacao, "dados": dados }`
- Exporte funções específicas:
  1. `cadastrarLoteMake(dadosLote)` -> `tipo_operacao: "CADASTRAR_LOTE"`
  2. `analisarEstoqueMake(productIds = [])` -> `tipo_operacao: "ANALISAR_ESTOQUE"`
  3. `enviarDecisaoPrecoMake({ suggestionId, action, customPrice, decididoPor })` -> `tipo_operacao: "DECISAO_PRECO"`
  4. `registrarMovimentacaoMake(dadosMovimentacao)` -> `tipo_operacao: "MOVIMENTACAO_ESTOQUE"` (envolva em `try/catch` silencioso para não bloquear a UI caso a rota opcional de movimentação física ainda não esteja ativa no Make).

### 2. Correção e Integração do Modal de Cadastro (`src/components/LotModal.jsx` e fluxo de criação)
- **Bugfix obrigatório em `LotModal.jsx`:** Na função `handleCategoryChange`, remova a referência inexistente às variáveis `marca` e `setMarca` (que causam `ReferenceError` ao trocar de categoria), mantendo apenas `setCategoria(cat)` e `setLote(generateLotCode(cat))`.
- Ao submeter o formulário ("Cadastrar Lote" ou "Salvar e cadastrar outro"):
  - Envie os dados para `cadastrarLoteMake` com `responsavel: "Dona Célia"`.
  - **Regra de consolidação (soma de estoque):** Tanto no estado local do React quanto ao sincronizar o retorno do Make, verifique se já existe um item na lista com o mesmo `nome` (`trim().toLowerCase()`) e a mesma `dataValidade`.
    - Se existir: **some** `quantidadeInicial` ao `quantidadeDisponivel` e `quantidadeInicial` do item existente, anexe o novo código de `lote` e registre a entrada no Histórico de Movimentações.
    - Se não existir: insira o novo produto na lista mantendo a ordenação estritamente **FEFO** (vencimento mais próximo no topo) e registre no Histórico.

### 3. Botão "Analisar com IA" (`ANALISAR_ESTOQUE`)
- Ao clicar em analisar estoque (geral ou por itens selecionados), ative o estado de loading (`skeleton` / spinner) e chame `analisarEstoqueMake(productIds)`.
- Para cada item retornado em `response.results` com `status === "PENDING"`, atualize o produto correspondente no estado da aplicação preenchendo `sugestaoIA` com:
  - `ativo: true`
  - `suggestionId: item.suggestionId`
  - `precoSugerido: item.suggestedPrice`
  - `descontoSugerido: item.discountPercent`
  - `motivo: item.reason`
  - `urgency: item.urgency`
- Exiba um toast informando quantas novas sugestões foram geradas pela IA.

### 4. Ações de Decisão da IA (`ACEITAR`, `PERSONALIZAR`, `REJEITAR`)
- Todas as 3 ações devem chamar `enviarDecisaoPrecoMake` enviando um `decisionId` único (`DEC-${Date.now()}`), o `suggestionId` do item, a `action` e `decididoPor: "Dona Célia"`:
  - **Aceitar IA (`action: "ACEITAR"`):** Aplica `precoSugerido` como preço promocional atual, marca a sugestão como `"Aprovada"`, exibe o item na aba **Vitrine "Última Hora"**, registra `preco_alterado_ia` no Histórico de Movimentações e exibe toast com feedback visual verde.
  - **Personalizar (`action: "PERSONALIZAR"`):** Valida no front-end se `customPrice` é maior que `0`, maior ou igual ao `precoMinimo` e respeita o desconto máximo de 70% (`customPrice >= Math.ceil(precoOriginal * 100 * 0.30) / 100` e `customPrice <= precoOriginal`). Envia `customPrice`, atualiza o preço do produto, recalcula o percentual de desconto, publica na Vitrine e registra `preco_personalizado` no Histórico.
  - **Rejeitar (`action: "REJEITAR"`):** Mantém `precoOriginal` intacto, marca a sugestão como `"Rejeitada"`, remove o item da Vitrine (se aplicável) e registra `sugestao_rejeitada` no Histórico.

### 5. Ações Operacionais de Estoque (`Descartar`, `Venda Normal`, `Direcionar para Self-Service`)
- Garanta que produtos **Vencidos** (`diasRestantes < 0`) tenham todas as ações bloqueadas, permitindo exclusivamente **Descartar**.
- Ao confirmar **Descartar** (com quantidade via stepper):
  - Subtraia a quantidade de `quantidadeDisponivel` e some em `quantidadeDescartada`.
  - Registre no Histórico de Movimentações como perda (`- R$ X,XX perdido`).
  - **Regra de KPI:** Itens descartados **NUNCA** entram na contagem de "Alimentos Recuperados" nem no "Desperdício Evitado (R$)"; eles somam apenas no indicador de perdas/descartados.
- Ao confirmar **Venda Normal** ou **Direcionar para Self-Service**:
  - Subtraia a quantidade de `quantidadeDisponivel`, some em `quantidadeVendida` (ou saldo self-service) e atualize os KPIs de **Alimentos Recuperados** e **Valor Comercial Recuperado** (`quantidade * precoOriginal`) apenas quando houver venda ou utilização efetiva.
  - Registre o evento no Histórico de Movimentações e dispare `registrarMovimentacaoMake` em segundo plano.
- Ao confirmar a ação de **Descartar** na tabela FEFO ou no menu de destino operacional:
  - Chame `callMakeWebhook("DESCARTAR_LOTE", { groupKey: produto.groupKey || `["${produto.id}","${produto.dataValidade}"]`, productId: produto.id, lote: produto.lote, quantidade: quantidadeDescartada, motivo: "Descarte operacional", responsavel: "Dona Célia" })`.
  - Se a quantidade descartada for igual ao saldo total disponível (ou quando a resposta retornar `status: "CONCLUIDO"`), remova o item da lista ativa de produtos na tela, atualize os indicadores de perdas/descartados e adicione o registro no Histórico de Movimentações com impacto financeiro negativo (`- R$ X,XX perdido`).

Revise os imports, garanta que não haja erros de console ou variáveis indefinidas e mantenha toda a interface em Português do Brasil (moeda `R$ 0,00` e datas `DD/MM/AAAA`).
```

</details>

---

## 🤖 O que a IA entregou

A partir do prompt, a IA gerou ou atualizou:

- **Camada de API (`src/services/api.js`):** função central `callMakeWebhook` com envelope `{ tipo_operacao, dados }`, timeout de 20 segundos, leitura da URL por variável de ambiente e as quatro funções específicas (`cadastrarLoteMake`, `analisarEstoqueMake`, `enviarDecisaoPrecoMake` e `registrarMovimentacaoMake`).
- **Correção do `LotModal.jsx`:** remoção das referências a `marca` e `setMarca` em `handleCategoryChange`, eliminando o `ReferenceError` ao trocar de categoria.
- **Fluxo de cadastro integrado ao Make**, com consolidação de estoque para lotes de mesmo nome e validade, inserção ordenada por FEFO e registro no Histórico.
- **Botão "Analisar com IA"** com estado de loading, preenchimento de `sugestaoIA` a partir de `response.results` e toast com a quantidade de novas sugestões.
- **Ações de decisão da IA** (Aceitar, Personalizar e Rejeitar) com `decisionId` único, validação do preço personalizado, publicação na Vitrine "Última Hora" e registro no Histórico.
- **Ações operacionais de estoque** (Descartar, Venda Normal e Self-Service) com bloqueio de produtos vencidos, atualização de saldos e KPIs, e envio em segundo plano da movimentação ao Make.
- **Fallback local** com `mock.js` mantido para falhas de requisição ou uso offline.

---

## 🔧 O que foi corrigido ou implementado na construção do projeto

- **Bug no cadastro de lote:** corrigido o `ReferenceError` no `LotModal.jsx`, que impedia trocar a categoria no formulário.
- **Integração unificada:** substituí rotas separadas por **um único webhook** do Make, diferenciando as operações pelo campo `tipo_operacao`.
- **Resiliência:** definido timeout de 20 segundos para aguardar o Gemini, `try/catch` silencioso na rota de movimentação e fallback com `mock.js` para o app continuar funcionando offline.
- **Consolidação de estoque:** lotes com mesmo nome e mesma validade passam a somar quantidades, evitando linhas duplicadas na tabela FEFO.
- **Regras de KPI protegidas:** descartes não entram em "Alimentos Recuperados" nem em "Desperdício Evitado", e o valor comercial recuperado só considera venda ou utilização efetiva.
- **Validação de preço personalizado:** preço maior que zero, respeito ao preço mínimo e desconto máximo de 70% antes de enviar a decisão ao Make.
- **Produtos vencidos bloqueados:** apenas o descarte fica disponível.
- **Testes e correções finais:** [descreva aqui bugs encontrados na integração real, como formato de resposta do Make, CORS, sugestões duplicadas ou timeout].
- **Estado final das integrações:** [descreva aqui o que está ativo em produção (Make, Google Sheets, Gemini) e o que permanece em modo demonstrativo].

---

## 🔗 Links

- **Aplicação (deploy):** https://freshflow-pi.vercel.app/
- **Repositório:** https://github.com/dgarauj04/FreshFlow