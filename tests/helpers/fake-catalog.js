import { createServer } from 'node:http';

/**
 * Dublê da products-api (#33) com o mesmo contrato de leitura que o estoque usa:
 * GET /api/products?page=&pageSize= e GET /api/products/sku/:sku.
 * Os testes trocam `products` à vontade para simular mudanças no catálogo.
 */
export async function startFakeCatalog(products = []) {
  const state = { products, requests: [], down: false };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    state.requests.push(url.pathname + url.search);
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (state.down) return send(500, { error: { code: 'boom', message: 'fora' } });
    const sku = /^\/api\/products\/sku\/(.+)$/.exec(url.pathname);
    if (sku) {
      const p = state.products.find((x) => x.sku === decodeURIComponent(sku[1]).toUpperCase());
      return p ? send(200, p) : send(404, { error: { code: 'not_found', message: 'Produto não encontrado.' } });
    }
    if (url.pathname === '/api/products') {
      const page = Number(url.searchParams.get('page') || 1);
      const size = Number(url.searchParams.get('pageSize') || 24);
      const sorted = [...state.products].sort((a, b) => a.sku.localeCompare(b.sku));
      return send(200, { items: sorted.slice((page - 1) * size, page * size), total: sorted.length, page, pageSize: size, pages: Math.max(1, Math.ceil(sorted.length / size)) });
    }
    return send(404, { error: { code: 'not_found' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/** Produto no formato que a products-api devolve. */
export const product = (id, sku, name, extra = {}) => ({ id, sku, name, unit: 'un', barcode: null, active: true, price: 1000, categoryPath: [], ...extra });
