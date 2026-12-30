/**
 * Inicia o Paiol. Variáveis (veja .env.example): PORT, HOST, DATABASE_FILE, API_KEY, CATALOG_URL,
 * STORE_UTC_OFFSET, CORS_ORIGINS, RATE_LIMIT, TRUST_PROXY.
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// O módulo node:sqlite ainda é marcado como experimental no Node 22: esconde só esse aviso.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => (String(warning).includes('SQLite') ? undefined : emitWarning.call(process, warning, ...args));

const { loadEnvFile } = await import('./http.js');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await loadEnvFile(resolve(root, '.env'));

const { createStock } = await import('./stock.js');
const { createInventoryServer, parseUtcOffset } = await import('./app.js');
const { createCatalogClient } = await import('./catalog-client.js');

const env = process.env;
const port = Number(env.PORT || 3013);
const host = env.HOST || '127.0.0.1';
const apiKey = (env.API_KEY ?? '').trim();
if (apiKey && apiKey.length < 16) {
  console.error('API_KEY precisa ter pelo menos 16 caracteres. Gere uma com: node -e "console.log(crypto.randomBytes(24).toString(\'base64url\'))"');
  process.exit(1);
}
let utcOffsetMinutes;
try {
  utcOffsetMinutes = parseUtcOffset(env.STORE_UTC_OFFSET || '-03:00');
} catch (error) {
  console.error(`STORE_UTC_OFFSET: ${error.message}`);
  process.exit(1);
}
const catalogUrl = (env.CATALOG_URL ?? '').trim();
if (catalogUrl && !/^https?:\/\/[^\s]+$/i.test(catalogUrl)) {
  console.error('CATALOG_URL deve começar com http:// ou https:// (ex.: http://127.0.0.1:3012).');
  process.exit(1);
}

const stock = createStock(resolve(root, env.DATABASE_FILE || 'data/inventory.db'));
const dist = resolve(root, 'dist');
const server = createInventoryServer({
  stock,
  catalog: catalogUrl ? createCatalogClient({ baseUrl: catalogUrl, timeoutMs: Number(env.CATALOG_TIMEOUT_MS || 5000) }) : null,
  apiKey,
  utcOffsetMinutes,
  staticDir: env.SERVE_STATIC !== 'false' && existsSync(dist) ? dist : null,
  corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY === 'true',
  rateLimit: { limit: Number(env.RATE_LIMIT || 240), windowMs: 60_000 },
});

// exposto na rede sem chave, não sobe: avisar no console não basta
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !apiKey) {
  console.error('HOST não é local: defina API_KEY (16+ caracteres). Sem ela, qualquer um na rede pode lançar movimentos.');
  process.exit(1);
}
server.listen(port, host, () => {
  const { items, movements } = stock.stats();
  console.log(`Paiol em http://${host === '0.0.0.0' ? 'localhost' : host}:${port} — ${items} itens, ${movements} movimentos`);
  console.log(catalogUrl ? `Catálogo de produtos: ${catalogUrl}` : 'CATALOG_URL não definida: só itens cadastrados aqui (sem sincronizar com a products-api).');
  if (!apiKey) console.log('API_KEY não definida: qualquer um na rede pode lançar movimentos. Defina antes de expor o servidor.');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () =>
    server.close(() => {
      stock.close();
      process.exit(0);
    }),
  );
}
