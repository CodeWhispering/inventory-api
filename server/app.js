/**
 * API do controle de estoque (Paiol).
 *
 * Leitura é pública; gravar exige a chave API_KEY (X-Api-Key ou Bearer) quando ela está definida.
 * Os produtos vêm do catálogo (products-api) quando CATALOG_URL está configurada.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError, createHttpServer, createRouter, intParam, readJson, readText, sendJson, sendText } from './http.js';
import { openApiSpec } from './openapi.js';
import { REASONS, SORTS, STATUSES } from './stock.js';
import { countSheetCsv, movementsToCsv, parseCountSheet, stockToCsv } from './stock-csv.js';
import { normalizeSku } from './shared/item.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const DAY = 86_400_000;

function parseId(raw, what = 'id') {
  if (!/^\d{1,9}$/.test(String(raw))) throw new HttpError(400, 'invalid_id', `O ${what} deve ser um número inteiro.`);
  return Number(raw);
}

function boolParam(query, name) {
  const raw = query.get(name);
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new HttpError(400, 'invalid_parameter', `"${name}" deve ser true ou false.`, { parameter: name });
}

/** "-03:00" → -180 */
export function parseUtcOffset(text) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m || Number(m[2]) > 14 || Number(m[3]) > 59) throw new Error('Fuso inválido: use o formato -03:00.');
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * Datas AAAA-MM-DD do relatório e dos filtros, no fuso da loja. `to` é inclusivo (o dia todo).
 * @returns {{ from: number|undefined, to: number|undefined }}
 */
export function dateRange(query, utcOffsetMinutes, { required = false, now = Date.now(), defaultDays = 30, maxDays = 366 } = {}) {
  const parse = (name) => {
    const raw = query.get(name);
    if (raw === null || raw === '') return undefined;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
    if (!m || Number.isNaN(ms) || new Date(ms).getUTCDate() !== Number(m[3])) throw new HttpError(400, 'invalid_parameter', `"${name}" deve ser uma data AAAA-MM-DD.`, { parameter: name });
    return ms - utcOffsetMinutes * 60_000;
  };
  let from = parse('from');
  let to = parse('to');
  if (to !== undefined) to += DAY;
  if (required) {
    const local = now + utcOffsetMinutes * 60_000;
    const todayStart = local - (local % DAY) - utcOffsetMinutes * 60_000;
    to ??= todayStart + DAY;
    from ??= to - defaultDays * DAY;
  }
  if (from !== undefined && to !== undefined) {
    if (from >= to) throw new HttpError(400, 'invalid_parameter', '"from" precisa ser antes de "to".', { parameter: 'from' });
    if (to - from > maxDays * DAY) throw new HttpError(400, 'invalid_parameter', `O período pode ter no máximo ${maxDays} dias.`, { parameter: 'from' });
  }
  return { from, to };
}

function itemFilters(query) {
  const q = (query.get('q') ?? '').trim();
  if (q.length > 100) throw new HttpError(400, 'invalid_parameter', '"q" pode ter no máximo 100 caracteres.', { parameter: 'q' });
  const status = query.get('status') || undefined;
  if (status && !STATUSES.includes(status)) throw new HttpError(400, 'invalid_parameter', `"status" deve ser um de: ${STATUSES.join(', ')}.`, { parameter: 'status' });
  const location = query.get('location');
  return { q: q || undefined, status, location: location === null ? undefined : location.trim(), active: boolParam(query, 'active') };
}

/**
 * @param {{ stock: ReturnType<import('./stock.js').createStock>, catalog?: ReturnType<import('./catalog-client.js').createCatalogClient>|null,
 *   apiKey?: string, utcOffsetMinutes?: number, staticDir?: string|null, corsOrigins?: string[], rateLimit?: object, trustProxy?: boolean, now?: () => Date }} options
 */
export function createInventoryServer({ stock, catalog = null, apiKey = '', utcOffsetMinutes = -180, staticDir = null, corsOrigins = [], rateLimit, trustProxy = false, now = () => new Date() }) {
  const expected = apiKey ? digest(apiKey) : null;
  const write = (handler) => async (ctx) => {
    if (expected) {
      const h = ctx.req.headers;
      const given = h['x-api-key'] ?? /^Bearer\s+(.+)$/i.exec(String(h.authorization ?? ''))?.[1];
      if (!given) throw new HttpError(401, 'missing_key', 'Alterar o estoque exige a chave (cabeçalho X-Api-Key).');
      if (!timingSafeEqual(digest(given), expected)) throw new HttpError(401, 'invalid_key', 'Chave inválida.');
    }
    return handler(ctx);
  };
  const needCatalog = () => {
    if (!catalog) throw new HttpError(503, 'catalog_not_configured', 'O catálogo de produtos não está configurado. Defina CATALOG_URL (endereço da products-api).');
    return catalog;
  };
  let syncing = null;

  /** Item pelo id, ou pelo SKU, buscando no catálogo se ainda não existir aqui. */
  async function resolveItem(body) {
    if (body?.itemId !== undefined) return parseId(body.itemId, 'itemId');
    const sku = normalizeSku(body?.sku);
    if (!sku) throw new HttpError(422, 'validation_failed', 'Confira os campos destacados.', { item: 'Informe itemId ou sku.' });
    const local = stock.findBySku(sku);
    if (local) return local.id;
    if (!catalog) throw new HttpError(404, 'not_found', `Nenhum item com o SKU ${sku}.`, { item: `Nenhum item com o SKU ${sku}.` });
    const product = await catalog.getBySku(sku);
    if (!product) throw new HttpError(404, 'not_found', `O SKU ${sku} não existe aqui nem no catálogo de produtos.`, { item: `O SKU ${sku} não existe aqui nem no catálogo de produtos.` });
    const again = stock.findBySku(sku); // outra requisição pode ter criado enquanto o catálogo respondia
    if (again) return again.id;
    return stock.createItem({ sku: product.sku, name: product.name, unit: product.unit, barcode: product.barcode, active: product.active }, { source: 'catalog', catalogId: product.catalogId }).id;
  }

  const csv = (res, name, text) => sendText(res, 200, text, 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="${name}-${now().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' });

  const router = createRouter()
    .get('/api/health', ({ res }) => sendJson(res, 200, { status: 'ok', writeProtected: Boolean(apiKey), catalog: catalog ? { configured: true, url: catalog.baseUrl } : { configured: false }, lastSync: stock.lastSync(), ...stock.stats() }))
    .get('/api/openapi.json', ({ res }) => sendJson(res, 200, openApiSpec, { 'Cache-Control': 'public, max-age=3600' }))
    .get('/api/reasons', ({ res }) => sendJson(res, 200, REASONS, { 'Cache-Control': 'public, max-age=3600' }))

    // ------------------------------------------------------------ itens
    .get('/api/items', ({ res, query }) => {
      const sort = query.get('sort') || 'name';
      if (!Object.hasOwn(SORTS, sort)) throw new HttpError(400, 'invalid_parameter', `"sort" deve ser um de: ${Object.keys(SORTS).join(', ')}.`, { parameter: 'sort' });
      const result = stock.listItems({ ...itemFilters(query), sort, page: intParam(query, 'page', { min: 1, max: 10_000, fallback: 1 }), pageSize: intParam(query, 'pageSize', { min: 1, max: 200, fallback: 50 }) });
      sendJson(res, 200, result, { 'X-Total-Count': String(result.total) });
    })
    .post(
      '/api/items',
      write(async ({ req, res }) => {
        const item = stock.createItem(await readJson(req));
        sendJson(res, 201, item, { Location: `/api/items/${item.id}` });
      }),
    )
    .get('/api/items/sku/:sku', ({ res, params }) => {
      const item = stock.findBySku(decodeURIComponent(params.sku));
      if (!item) throw new HttpError(404, 'not_found', 'Item não encontrado.');
      sendJson(res, 200, item);
    })
    .get('/api/items/:id', ({ res, params }) => sendJson(res, 200, stock.getItem(parseId(params.id))))
    .patch(
      '/api/items/:id',
      write(async ({ req, res, params }) => sendJson(res, 200, stock.updateItem(parseId(params.id), await readJson(req)))),
    )
    .get('/api/items/:id/movements', ({ res, params, query }) => {
      const itemId = parseId(params.id);
      stock.getItem(itemId);
      const { from, to } = dateRange(query, utcOffsetMinutes);
      sendJson(res, 200, stock.listMovements({ itemId, from, to, page: intParam(query, 'page', { min: 1, max: 10_000, fallback: 1 }), pageSize: intParam(query, 'pageSize', { min: 1, max: 200, fallback: 50 }) }));
    })

    // ------------------------------------------------------------ movimentos
    .post(
      '/api/movements',
      write(async ({ req, res }) => {
        const body = await readJson(req);
        const key = req.headers['idempotency-key'];
        if (key !== undefined && !/^[\x21-\x7e]{8,100}$/.test(String(key))) throw new HttpError(400, 'invalid_idempotency_key', 'Idempotency-Key: de 8 a 100 caracteres visíveis (um UUID, por exemplo).');
        const { itemId, sku, ...rest } = body ?? {};
        const id = await resolveItem({ itemId, sku });
        const result = stock.move(id, rest, { idempotencyKey: key ?? null });
        sendJson(res, result.replayed ? 200 : 201, result, { Location: `/api/movements/${result.movement.id}`, ...(result.replayed ? { 'Idempotent-Replayed': 'true' } : {}) });
      }),
    )
    .get('/api/movements', ({ res, query }) => {
      const kind = query.get('kind') || undefined;
      if (kind && !['in', 'out', 'adjust', 'reversal'].includes(kind)) throw new HttpError(400, 'invalid_parameter', '"kind" deve ser in, out, adjust ou reversal.', { parameter: 'kind' });
      const q = (query.get('q') ?? '').trim().slice(0, 100) || undefined;
      const { from, to } = dateRange(query, utcOffsetMinutes);
      const itemId = query.get('itemId') ? parseId(query.get('itemId'), 'itemId') : undefined;
      const result = stock.listMovements({ itemId, kind, q, from, to, page: intParam(query, 'page', { min: 1, max: 10_000, fallback: 1 }), pageSize: intParam(query, 'pageSize', { min: 1, max: 200, fallback: 50 }) });
      sendJson(res, 200, result, { 'X-Total-Count': String(result.total) });
    })
    .get('/api/movements/:id', ({ res, params }) => sendJson(res, 200, stock.getMovement(parseId(params.id))))
    .post(
      '/api/movements/:id/reverse',
      write(async ({ req, res, params }) => {
        const body = req.headers['content-length'] === '0' || !req.headers['content-type'] ? {} : await readJson(req);
        sendJson(res, 201, stock.reverse(parseId(params.id), { note: body?.note ?? '' }));
      }),
    )

    // ------------------------------------------------------------ contagem, alertas, relatório
    .post(
      '/api/counts',
      write(async ({ req, res, query }) => {
        const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (type === 'text/csv') {
          const sheet = parseCountSheet(await readText(req, { limit: 2 * 1024 * 1024 }));
          if (sheet.error) throw new HttpError(422, 'invalid_sheet', sheet.error);
          if (!sheet.lines.length) throw new HttpError(422, 'nothing_counted', 'Nenhuma linha com a coluna "Contado" preenchida.');
          try {
            const report = stock.count({ lines: sheet.lines, note: query.get('note') ?? 'Contagem por planilha', dryRun: query.get('dryRun') === 'true' });
            return sendJson(res, report.dryRun ? 200 : 201, { ...report, skipped: sheet.skipped });
          } catch (error) {
            // Erros por linha: troca a posição na lista pela linha da planilha
            if (Array.isArray(error.details?.lines)) error.details.lines = error.details.lines.map((e) => ({ ...e, line: sheet.lines[e.index].line }));
            throw error;
          }
        }
        const body = await readJson(req, { limit: 512 * 1024 });
        const report = stock.count({ lines: body?.lines, note: body?.note ?? '', dryRun: body?.dryRun === true });
        return sendJson(res, report.dryRun ? 200 : 201, report);
      }),
    )
    .get('/api/alerts', ({ res }) => sendJson(res, 200, { items: stock.alerts() }))
    .get('/api/reports/turnover', ({ res, query }) => {
      const { from, to } = dateRange(query, utcOffsetMinutes, { required: true, now: now().getTime() });
      sendJson(res, 200, stock.turnover({ from, to }));
    })

    // ------------------------------------------------------------ planilhas
    .get('/api/export/stock.csv', ({ res, query }) => csv(res, 'estoque', stockToCsv(stock.allItems(itemFilters(query)), { utcOffsetMinutes })))
    .get('/api/export/count-sheet.csv', ({ res, query }) => csv(res, 'contagem', countSheetCsv(stock.allItems({ ...itemFilters(query), active: true }))))
    .get('/api/export/movements.csv', ({ res, query }) => {
      const { from, to } = dateRange(query, utcOffsetMinutes);
      csv(res, 'movimentos', movementsToCsv(stock.allMovements({ from, to }), { utcOffsetMinutes }));
    })

    // ------------------------------------------------------------ catálogo de produtos
    .get('/api/sync', ({ res }) => sendJson(res, 200, { configured: Boolean(catalog), url: catalog?.baseUrl ?? null, lastSync: stock.lastSync() }))
    .post(
      '/api/sync',
      write(async ({ res }) => {
        const client = needCatalog();
        // Duas sincronizações ao mesmo tempo esperam a mesma busca.
        syncing ??= client.fetchAll().finally(() => (syncing = null));
        const products = await syncing;
        sendJson(res, 200, stock.syncFromCatalog(products, { source: client.baseUrl }));
      }),
    );

  return createHttpServer({ router, staticDir, corsOrigins, rateLimit, trustProxy, now: () => now().getTime() });
}
