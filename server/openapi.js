/** Descrição OpenAPI 3.1 (servida em /api/openapi.json). */
const json = (schema) => ({ 'application/json': { schema } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const error = (description) => ({ description, content: json(ref('Error')) });
const str = (extra = {}) => ({ type: 'string', ...extra });
const int = (extra = {}) => ({ type: 'integer', ...extra });
const key = { security: [{ apiKey: [] }] };
const id = { name: 'id', in: 'path', required: true, schema: int() };
const qty = (description) => ({ oneOf: [{ type: 'number', minimum: 0 }, str({ example: '1,5' })], description: `${description} (número ou texto "1,5"; unidades contáveis só inteiras)` });
const dates = [
  { name: 'from', in: 'query', schema: str({ format: 'date' }), description: 'AAAA-MM-DD, no fuso da loja (STORE_UTC_OFFSET)' },
  { name: 'to', in: 'query', schema: str({ format: 'date' }), description: 'AAAA-MM-DD, inclusivo' },
];
const page = [
  { name: 'page', in: 'query', schema: int() },
  { name: 'pageSize', in: 'query', schema: int({ maximum: 200 }) },
];
const itemFilters = [
  { name: 'q', in: 'query', schema: str({ maxLength: 100 }), description: 'SKU, nome, código de barras ou local (sem acento)' },
  { name: 'status', in: 'query', schema: str({ enum: ['out', 'low', 'ok', 'over'] }) },
  { name: 'location', in: 'query', schema: str() },
  { name: 'active', in: 'query', schema: { type: 'boolean' } },
];

const itemInput = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sku: str({ pattern: '^[A-Z0-9][A-Z0-9._-]{1,31}$' }),
    name: str({ maxLength: 120 }),
    unit: str({ enum: ['un', 'kg', 'g', 'l', 'ml', 'm', 'cx', 'pct', 'par'] }),
    barcode: { type: ['string', 'null'] },
    minStock: qty('Estoque mínimo'),
    maxStock: { ...qty('Estoque máximo (0 ou null = sem máximo)'), nullable: true },
    location: str({ maxLength: 40, description: 'Onde fica (ex.: "Corredor 2")' }),
    active: { type: 'boolean' },
  },
};

export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Paiol — API de controle de estoque',
    version: '1.0.0',
    description:
      'Estoque por movimentações: o saldo é sempre a soma de entradas, saídas, ajustes de contagem e estornos, com custo médio ponderado. Quantidades vêm em milésimos nas respostas (1500 = 1,5). Leitura pública; escrita com X-Api-Key quando API_KEY está definida.',
    license: { name: 'MIT' },
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } },
    schemas: {
      ItemInput: itemInput,
      Item: {
        type: 'object',
        properties: {
          id: int(),
          sku: str(),
          name: str(),
          unit: str(),
          balance: int({ description: 'Saldo em milésimos' }),
          value: int({ description: 'Valor em estoque, centavos' }),
          averageCost: int({ description: 'Custo médio, centavos por unidade' }),
          status: str({ enum: ['out', 'low', 'ok', 'over'] }),
          minStock: int(),
          maxStock: { type: ['integer', 'null'] },
          location: str(),
          source: str({ enum: ['local', 'catalog'] }),
          catalogMissing: { type: 'boolean', description: 'Era do catálogo e sumiu dele na última sincronização' },
        },
      },
      Movement: {
        type: 'object',
        properties: {
          id: int(),
          itemId: int(),
          kind: str({ enum: ['in', 'out', 'adjust', 'reversal'] }),
          reason: str(),
          quantity: int({ description: 'Delta com sinal, em milésimos' }),
          unitCost: int(),
          valueDelta: int(),
          balanceAfter: int(),
          valueAfter: int(),
          reversalOf: { type: ['integer', 'null'] },
          reversedBy: { type: ['integer', 'null'] },
          at: str({ format: 'date-time' }),
        },
      },
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: str(), message: str(), details: { type: ['object', 'null'] } } } } },
    },
  },
  paths: {
    '/api/health': { get: { summary: 'Situação, totais e catálogo configurado', responses: { 200: { description: 'OK' } } } },
    '/api/reasons': { get: { summary: 'Motivos aceitos para entrada e saída', responses: { 200: { description: '{ in: {...}, out: {...} }' } } } },
    '/api/items': {
      get: { summary: 'Itens com saldo, custo médio e situação', parameters: [...itemFilters, { name: 'sort', in: 'query', schema: str({ enum: ['name', 'sku', 'balance_asc', 'value_desc', 'status'] }) }, ...page], responses: { 200: { description: '{ items, total, page, pages, locations }' } } },
      post: { ...key, summary: 'Cadastra item local (sem catálogo)', requestBody: { required: true, content: json(ref('ItemInput')) }, responses: { 201: { description: 'Criado', content: json(ref('Item')) }, 409: error('SKU repetido'), 422: error('Campos inválidos') } },
    },
    '/api/items/{id}': {
      parameters: [id],
      get: { summary: 'Item', responses: { 200: { description: 'OK', content: json(ref('Item')) }, 404: error('Não encontrado') } },
      patch: { ...key, summary: 'Mínimo, máximo, local, ativo (nome e unidade só em item local; unidade só sem movimentos)', requestBody: { required: true, content: json(ref('ItemInput')) }, responses: { 200: { description: 'OK' }, 422: error('Campos inválidos') } },
    },
    '/api/items/sku/{sku}': { get: { summary: 'Item pelo SKU', parameters: [{ name: 'sku', in: 'path', required: true, schema: str() }], responses: { 200: { description: 'OK' }, 404: error('Não encontrado') } } },
    '/api/items/{id}/movements': { get: { summary: 'Ficha do item (kardex): movimentos com saldo e custo médio depois de cada um', parameters: [id, ...dates, ...page], responses: { 200: { description: '{ items: Movement[], total }' } } } },
    '/api/movements': {
      get: { summary: 'Movimentos, do mais novo ao mais antigo', parameters: [{ name: 'kind', in: 'query', schema: str({ enum: ['in', 'out', 'adjust', 'reversal'] }) }, { name: 'itemId', in: 'query', schema: int() }, { name: 'q', in: 'query', schema: str() }, ...dates, ...page], responses: { 200: { description: '{ items: Movement[], total }' } } },
      post: {
        ...key,
        summary: 'Entrada ou saída. Com sku de um produto que ainda não está no estoque, busca no catálogo e cria o item',
        parameters: [{ name: 'Idempotency-Key', in: 'header', schema: str({ minLength: 8, maxLength: 100 }), description: 'Repetir a chamada com a mesma chave devolve o movimento já gravado (200, Idempotent-Replayed: true)' }],
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            properties: {
              itemId: int(),
              sku: str(),
              type: str({ enum: ['in', 'out'] }),
              quantity: qty('Quantidade'),
              unitCost: { oneOf: [int(), str({ example: '11,20' })], description: 'Custo unitário da entrada (obrigatório em compra)' },
              reason: str({ description: 'in: compra, devolucao, producao, outra · out: venda, consumo, perda, devolucao, outra' }),
              document: str({ maxLength: 60, description: 'Nota fiscal, pedido…' }),
              note: str({ maxLength: 200 }),
            },
            required: ['type', 'quantity'],
          }),
        },
        responses: { 201: { description: '{ movement, item }' }, 200: { description: 'Repetição com a mesma Idempotency-Key' }, 404: error('SKU desconhecido'), 409: error('insufficient_stock (details.balance) ou inactive_item'), 422: error('Campos inválidos ou idempotency_mismatch') },
      },
    },
    '/api/movements/{id}': { get: { summary: 'Movimento', parameters: [id], responses: { 200: { description: 'OK', content: json(ref('Movement')) } } } },
    '/api/movements/{id}/reverse': { post: { ...key, summary: 'Estorna (lança o oposto; uma vez só; estorno não se estorna)', parameters: [id], responses: { 201: { description: '{ movement, item }' }, 409: error('already_reversed, not_reversible ou insufficient_stock') } } },
    '/api/counts': {
      post: {
        ...key,
        summary: 'Contagem física: as diferenças viram ajustes. JSON { lines: [{ sku|itemId, counted }], note, dryRun } ou a folha de contagem em text/csv (?dryRun=true)',
        parameters: [{ name: 'dryRun', in: 'query', schema: { type: 'boolean' }, description: 'Só para text/csv' }],
        responses: { 200: { description: 'Prévia' }, 201: { description: '{ countId, lines[{ before, counted, diff, valueDelta }], adjusted, valueDelta }' }, 422: error('Linhas com problema (details.lines)') },
      },
    },
    '/api/alerts': { get: { summary: 'Itens zerados ou abaixo do mínimo, com sugestão de compra', responses: { 200: { description: '{ items }' } } } },
    '/api/reports/turnover': { get: { summary: 'Giro e cobertura por item no período (padrão: últimos 30 dias; máximo 366)', parameters: dates, responses: { 200: { description: '{ items[{ consumption, averageStock, turnover, coverageDays, idle }], totals }' } } } },
    '/api/export/stock.csv': { get: { summary: 'Planilha de saldos', parameters: itemFilters, responses: { 200: { description: 'text/csv' } } } },
    '/api/export/movements.csv': { get: { summary: 'Planilha de movimentos', parameters: dates, responses: { 200: { description: 'text/csv' } } } },
    '/api/export/count-sheet.csv': { get: { summary: 'Folha de contagem (coluna "Contado" para preencher)', parameters: itemFilters, responses: { 200: { description: 'text/csv' } } } },
    '/api/sync': {
      get: { summary: 'Catálogo configurado e última sincronização', responses: { 200: { description: 'OK' } } },
      post: { ...key, summary: 'Traz os produtos do catálogo (products-api): cria, atualiza e marca os que sumiram', responses: { 200: { description: '{ created, updated, unchanged, linked, missing, conflicts[] }' }, 502: error('Catálogo fora do ar'), 503: error('CATALOG_URL não configurada') } },
    },
  },
};
