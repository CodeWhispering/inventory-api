/**
 * Cliente da API de produtos (products-api, #33 do portfólio). O estoque usa só a leitura,
 * que é pública: GET /api/products (paginado) e GET /api/products/sku/:sku.
 */
import { HttpError } from './http.js';

/**
 * @param {{ baseUrl: string, timeoutMs?: number, fetch?: typeof fetch }} options
 */
export function createCatalogClient({ baseUrl, timeoutMs = 5000, fetch: doFetch = globalThis.fetch }) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function call(path) {
    let res;
    try {
      res = await doFetch(`${base}${path}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? `não respondeu em ${timeoutMs / 1000} s` : 'não está acessível';
      throw new HttpError(502, 'catalog_unavailable', `O catálogo de produtos (${base}) ${reason}.`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(502, 'catalog_error', `O catálogo de produtos respondeu ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new HttpError(502, 'catalog_error', 'O catálogo de produtos respondeu algo que não é JSON.');
    }
  }

  const pick = (p) => ({ catalogId: p.id, sku: p.sku, name: p.name, unit: p.unit, barcode: p.barcode ?? null, active: p.active !== false });

  return {
    baseUrl: base,

    /** Todos os produtos, página por página (100 por vez, no máximo 200 páginas). */
    async fetchAll() {
      const out = [];
      for (let page = 1; page <= 200; page += 1) {
        const data = await call(`/api/products?sort=sku&pageSize=100&page=${page}`);
        if (!data || !Array.isArray(data.items)) throw new HttpError(502, 'catalog_error', 'Resposta inesperada do catálogo de produtos.');
        out.push(...data.items.map(pick));
        if (page >= (data.pages ?? 1)) return out;
      }
      throw new HttpError(502, 'catalog_error', 'Catálogo grande demais para sincronizar de uma vez (mais de 20.000 produtos).');
    },

    /** Um produto pelo SKU, ou null. */
    async getBySku(sku) {
      const p = await call(`/api/products/sku/${encodeURIComponent(sku)}`);
      return p ? pick(p) : null;
    },
  };
}
