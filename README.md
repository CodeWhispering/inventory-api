![Paiol — controle de estoque por movimentações](.github/banner.png)

# Paiol — controle de estoque por movimentações

[![Testes](https://github.com/CodeWhispering/inventory-api/actions/workflows/testes.yml/badge.svg)](https://github.com/CodeWhispering/inventory-api/actions/workflows/testes.yml)

API REST de controle de estoque em Node.js com SQLite embutido. O saldo **nunca é editado**: ele é sempre a soma das entradas, saídas, ajustes de contagem e estornos. Cada movimento guarda o saldo e o valor do estoque depois dele, com **custo médio ponderado**. Isso dá a ficha do item (kardex), os alertas de estoque mínimo e o relatório de giro sem nenhum número "corrigido à mão".

É a segunda peça do mini-ERP do portfólio: os produtos vêm da **API de produtos (#33, Gôndola)**. A sincronização é feita pelo catálogo inteiro ou um produto por vez, na hora de lançar um movimento pelo SKU.

![Paiol — estoque com alertas de reposição e medidores de saldo](screenshots/desktop.png)

## O problema

Em muitas lojas pequenas, o estoque é uma coluna "quantidade" que qualquer um altera. Com o tempo:
- ninguém sabe por que o número mudou;
- uma venda lançada duas vezes some no meio das outras;
- o saldo fica negativo;
- o valor do estoque é um chute;
- a pergunta "o que está parado na prateleira?" não tem resposta.

O Paiol trata o estoque como um livro-razão:

| Regra | Como funciona |
|---|---|
| **Saldo = soma dos movimentos** | Não existe "editar quantidade". Para corrigir, faz-se uma contagem (gera ajuste) ou um estorno. Um teste com 60 operações aleatórias confere que o saldo é sempre a soma |
| **Sem saldo negativo** | Saída maior que o saldo é recusada (`409`), e a mensagem diz quanto há |
| **Custo médio ponderado** | Cada compra recalcula o custo médio. A saída leva a parte proporcional do valor (35 de 60 unidades levam 35/60 do valor), então o custo médio do que fica não muda com arredondamento. Zerou o saldo, zerou o valor: nenhum centavo perdido |
| **Quantidades sem erro de ponto flutuante** | Guardadas em milésimos (1,5 kg = 1500). Unidades contáveis (un, cx, pct…) só aceitam inteiros |
| **Estorno em vez de apagar** | O estorno lança o movimento oposto e aponta para o original. Cada movimento é estornado uma vez só, e estorno não se estorna. Entrada já consumida não pode ser estornada (deixaria o saldo negativo) |
| **Sem lançamento duplicado** | Com o cabeçalho `Idempotency-Key`, repetir a mesma chamada (rede caiu, o caixa reenviou) devolve o movimento já gravado. A página usa isso: um clique duplo não lança duas vezes |
| **Contagem física** | Informe o contado. A diferença para o sistema vira um ajuste, valorizado pelo custo médio, com prévia antes de gravar |

## Funcionalidades

**API**
- **Itens** com saldo, custo médio, valor, situação (zerado, abaixo do mínimo, ok, acima do máximo), mínimo, máximo e local.
- **Entradas** (compra, devolução de cliente, produção, outra) e **saídas** (venda, uso interno, perda, devolução ao fornecedor, outra), com documento e observação.
- **Ficha do item** (kardex): movimentos com saldo e custo médio depois de cada um.
- **Alertas de reposição**: itens zerados ou abaixo do mínimo, com sugestão de compra (até o máximo; sem máximo, até o dobro do mínimo).
- **Relatório de giro** por período:
  - consumo (saídas menos os estornos delas);
  - saldo médio ponderado pelo tempo;
  - giro = consumo ÷ saldo médio;
  - cobertura em dias;
  - itens parados;
  - giro geral em valor (custo das saídas ÷ estoque médio).
- **Contagem física** por JSON ou pela **folha de contagem**: exporte a planilha, preencha a coluna "Contado" no Excel e envie de volta. Os erros voltam com o número da linha.
- **Planilhas** de saldos e de movimentos (`;` e vírgula decimal, abrem direto no Excel em português), com datas no fuso da loja.
- **Integração com o catálogo (products-api)**:
  - sincroniza todas as páginas do catálogo;
  - cria os itens que faltam e atualiza nome e código de barras;
  - liga itens locais que tenham o mesmo SKU;
  - marca "fora do catálogo" os que sumiram, sem apagar, porque eles têm histórico;
  - não muda a unidade de um item que já tem movimentos e avisa o conflito.
- Lançar um movimento com o SKU de um produto que ainda não está no estoque busca o produto no catálogo e cria o item na hora.
- Itens locais (sem catálogo) também funcionam.
- Chave de escrita opcional (`API_KEY`), leitura pública, limite de requisições por IP e documentação OpenAPI em `/api/openapi.json`.

**Página**
- Estoque com medidor de saldo por item (preenchimento = saldo, traço = mínimo, pontilhado = máximo), filtros por situação e local, busca e alerta de reposição com o atalho "comprar N".
- Lançamento com busca do item e prévia do resultado antes de gravar ("saldo passa de 30 kg para 3,5 kg; fica abaixo do mínimo" ou "custo médio: R$ 11,20 → R$ 11,68").
- Ficha do item na lateral, com o gráfico do saldo no tempo e a linha do mínimo.
- Movimentos com estorno.
- Giro com indicadores do período.
- Contagem física com prévia das diferenças.
- Botão de sincronizar o catálogo.

## Endpoints

| Método e rota | O que faz |
|---|---|
| `GET /api/items` | Itens com saldo (`q`, `status`, `location`, `active`, `sort`, `page`) |
| `POST /api/items` · `PATCH /api/items/:id` | Cadastra item local · altera mínimo, máximo, local, ativo (nome e unidade só em item local; a unidade só muda sem movimentos) |
| `GET /api/items/:id` · `GET /api/items/sku/:sku` | Um item |
| `GET /api/items/:id/movements` | Ficha do item (kardex) |
| `POST /api/movements` | Entrada ou saída (`itemId` ou `sku`, `type`, `quantity`, `unitCost`, `reason`, `document`, `note`; cabeçalho `Idempotency-Key` opcional) |
| `GET /api/movements` · `GET /api/movements/:id` | Movimentos (`kind`, `itemId`, `q`, `from`, `to`) |
| `POST /api/movements/:id/reverse` | Estorno |
| `POST /api/counts` | Contagem física (JSON ou `text/csv`; `dryRun`) |
| `GET /api/alerts` | Reposição |
| `GET /api/reports/turnover?from=&to=` | Giro (padrão: últimos 30 dias; até 366) |
| `GET /api/export/stock.csv` · `movements.csv` · `count-sheet.csv` | Planilhas |
| `GET /api/sync` · `POST /api/sync` | Estado e execução da sincronização com o catálogo |
| `GET /api/health` · `/api/reasons` · `/api/openapi.json` | Saúde e totais · motivos · documentação |

Nas respostas, quantidades vêm em **milésimos** (`balance: 1500` = 1,5) e dinheiro em **centavos**. Na entrada, a API aceita texto brasileiro: `"quantity": "1,5"`, `"unitCost": "11,20"`.

```bash
# compra de 40 unidades a R$ 11,20, sem risco de lançar duas vezes
curl -X POST http://localhost:3013/api/movements \
  -H "Content-Type: application/json" -H "X-Api-Key: $API_KEY" \
  -H "Idempotency-Key: nf-1203-linha-1" \
  -d '{"sku":"CAF-500","type":"in","quantity":40,"unitCost":"11,20","reason":"compra","document":"NF 1203"}'

# venda de 3
curl -X POST http://localhost:3013/api/movements \
  -H "Content-Type: application/json" -H "X-Api-Key: $API_KEY" \
  -d '{"sku":"CAF-500","type":"out","quantity":3,"reason":"venda","document":"Pedido 88"}'
```

## Integração com a API de produtos (#33)

1. Suba a **products-api** (porta 3012).
2. Neste projeto, deixe `CATALOG_URL=http://127.0.0.1:3012` no `.env` (já é o exemplo do `.env.example`).
3. Clique em **Sincronizar catálogo** ou chame `POST /api/sync`.

O Paiol usa só a leitura pública da products-api (`GET /api/products` paginado e `GET /api/products/sku/:sku`), então a `API_KEY` de lá não é necessária aqui. Mínimo, máximo e local são do estoque e a sincronização não mexe neles. Sem `CATALOG_URL`, o Paiol funciona sozinho com itens cadastrados nele.

## Tecnologias

- **Node.js 22.13+** com `node:http`, `node:sqlite` e `node:crypto`. Nenhuma dependência de produção no servidor.
- Regras de quantidade, custo médio e situação em JavaScript puro, as mesmas no servidor e na página (a prévia do lançamento usa o mesmo cálculo).
- Página em JavaScript sem framework, com **Vite**. Fontes Chivo e Chivo Mono (Fontsource).
- **Vitest** + **jsdom** nos testes.

## Configuração

Copie `.env.example` para `.env`.

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` / `HOST` | `3013` / `127.0.0.1` | Onde o servidor escuta |
| `DATABASE_FILE` | `data/inventory.db` | Banco SQLite, criado sozinho |
| `API_KEY` | vazio | Chave para gravar (mínimo de 16 caracteres). **Vazio = qualquer um lança movimentos**; use só em máquina local. Defina antes de expor a API. Com `HOST` fora do seu computador, o servidor não sobe sem ela |
| `CATALOG_URL` | vazio | Endereço da products-api (ex.: `http://127.0.0.1:3012`). Vazio = sem catálogo |
| `CATALOG_TIMEOUT_MS` | `5000` | Tempo máximo de espera pelo catálogo |
| `STORE_UTC_OFFSET` | `-03:00` | Fuso da loja: define onde começa e termina cada dia nos relatórios e nas planilhas |
| `CORS_ORIGINS` · `RATE_LIMIT` · `TRUST_PROXY` | vazio · `240` · `false` | Origens liberadas, limite por minuto, proxy reverso |

## Instalação e execução

> **No Windows:** dois cliques em `iniciar.bat` instalam as dependências (só na primeira vez) e abrem o projeto.

Requer Node.js 22.13 ou mais novo.

```bash
npm install
npm run dev      # API em :3013 e página em http://localhost:5173
```

Se a products-api também estiver em modo dev, o Vite dela já ocupa a 5173. O Vite deste projeto usa a próxima porta livre e mostra o endereço no terminal.

Para usar como em produção:

```bash
npm run build
npm start        # API e página em http://localhost:3013
```

## Estrutura

```
inventory-api/
├── server/
│   ├── index.js           # .env e servidor
│   ├── app.js             # Rotas, chave de escrita, datas no fuso da loja, Idempotency-Key
│   ├── stock.js           # Itens, movimentos, custo médio, estorno, contagem, alertas, giro, sincronização
│   ├── catalog-client.js  # Leitura da products-api (paginada, com tempo limite)
│   ├── stock-csv.js       # Planilhas de saldo, movimentos e folha de contagem
│   ├── csv-core.js        # Leitor de CSV
│   ├── shared/            # Quantidades, custo médio, item, dinheiro, texto (os mesmos da página)
│   └── db.js · http.js · openapi.js
├── src/                   # Página: estoque, ficha, lançamento, movimentos, giro, contagem
└── tests/
```

## Evolução

Reaproveita peças do portfólio:
- dinheiro em centavos, cliente da API com o diálogo da chave e o padrão de prévia antes de gravar vêm da **Gôndola (#33)**;
- o leitor de CSV e as funções de texto vêm da **API de contatos (#30)**;
- a infraestrutura HTTP é a mesma das outras APIs.

As novidades são o livro-razão de movimentos com custo médio, a idempotência, o saldo médio ponderado pelo tempo e a integração entre dois serviços.

## Testes

```bash
npm test
```

44 testes:

- **Regras**:
  - quantidades em milésimos e unidades inteiras;
  - custo médio;
  - situação e sugestão de compra;
  - saldo médio ponderado pelo tempo;
  - validação do item;
  - folha de contagem.
- **API real** com SQLite em memória e relógio controlado:
  - compra sem custo recusada; custo médio ponderado; saída proporcional; saldo negativo recusado; zerar sem sobrar centavo;
  - **Idempotency-Key** (repetição, conteúdo diferente, chave inválida);
  - estorno (uma vez, estorno de estorno, entrada já consumida);
  - kardex;
  - **invariante "saldo = soma dos movimentos" com 60 operações aleatórias**;
  - contagem com prévia, erros de todas as linhas juntos e folha de contagem pelo CSV;
  - alertas;
  - **giro com números conferidos à mão** (consumo, saldo médio, cobertura, venda estornada fora do consumo, item parado);
  - datas no fuso da loja e planilhas;
  - sincronização com um dublê da products-api: paginação, item local ligado, renomeado, sumido, conflito de unidade, produto trazido pelo SKU, catálogo fora do ar e não configurado.
- **Navegador (jsdom)** contra a API real em processo separado:
  - indicadores, alerta e filtros;
  - ficha com gráfico e parâmetros (com o diálogo da chave);
  - saída com prévia e `Idempotency-Key`;
  - entrada com custo médio na prévia e erro no campo;
  - item trazido do catálogo pelo SKU;
  - estorno, giro, contagem e sincronização.
- **Infraestrutura HTTP** compartilhada.

As capturas de tela são geradas com a Gôndola (#33) real rodando ao lado: a sincronização, o produto novo trazido pelo SKU e o restante da integração aparecem funcionando de verdade.

## Capturas de tela

Produtos, quantidades, custos e documentos das capturas são fictícios.

| Ficha do item | Lançamento com prévia | Movimentos e estorno |
|---|---|---|
| ![Ficha com saldo no tempo](screenshots/item.png) | ![Saída com prévia do saldo](screenshots/movement.png) | ![Movimentos](screenshots/movements.png) |

| Giro do estoque | Contagem física | Celular |
|---|---|---|
| ![Giro](screenshots/turnover.png) | ![Contagem com diferenças](screenshots/count.png) | ![Celular](screenshots/mobile.png) |

## Licença

MIT
