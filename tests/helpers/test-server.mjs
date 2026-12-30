/**
 * Sobe o Paiol real (SQLite em memória) e um dublê do catálogo de produtos para os testes de
 * interface. Processo separado porque o jsdom não carrega node:sqlite. Gravar exige TEST_API_KEY.
 */
process.emitWarning = () => {};
const { createStock } = await import('../../server/stock.js');
const { createInventoryServer } = await import('../../server/app.js');
const { createCatalogClient } = await import('../../server/catalog-client.js');
const { startFakeCatalog, product } = await import('./fake-catalog.js');

const catalog = await startFakeCatalog([product(1, 'CAF-500', 'Café torrado 500 g'), product(2, 'ARZ-GRA', 'Arroz a granel', { unit: 'kg' }), product(3, 'AGU-500', 'Água mineral 500 ml'), product(9, 'OLEO-900', 'Óleo de soja 900 ml')]);
const DAY = 86_400_000;
const clock = { now: new Date(Date.now() - 20 * DAY) };
const stock = createStock(':memory:', { now: () => clock.now ?? new Date() });
const client = createCatalogClient({ baseUrl: catalog.url });
// o óleo ainda não está no estoque: o teste o traz pelo SKU
catalog.state.products = catalog.state.products.filter((p) => p.sku !== 'OLEO-900');
stock.syncFromCatalog(await client.fetchAll(), { source: catalog.url });
catalog.state.products.push(product(9, 'OLEO-900', 'Óleo de soja 900 ml'));
const id = (sku) => stock.findBySku(sku).id;
stock.updateItem(id('CAF-500'), { minStock: 10, maxStock: 60, location: 'Corredor 2' });
stock.updateItem(id('ARZ-GRA'), { minStock: 5, location: 'Depósito' });
stock.updateItem(id('AGU-500'), { minStock: 24, location: 'Câmara fria' });
stock.move(id('CAF-500'), { type: 'in', quantity: 40, unitCost: '11,20', document: 'NF 1' });
stock.move(id('ARZ-GRA'), { type: 'in', quantity: '30', unitCost: '5,80' });
stock.move(id('AGU-500'), { type: 'in', quantity: 48, unitCost: '0,95' });
clock.now = new Date(Date.now() - 10 * DAY);
stock.move(id('CAF-500'), { type: 'out', quantity: 22, document: 'Pedido 5' });
stock.move(id('AGU-500'), { type: 'out', quantity: 30 });
clock.now = null;

const server = createInventoryServer({ stock, catalog: client, apiKey: process.env.TEST_API_KEY ?? '', rateLimit: { limit: 10_000, windowMs: 60_000 } });
server.listen(0, '127.0.0.1', () => console.log(`PORT=${server.address().port}`));
process.on('SIGTERM', () => server.close(() => catalog.close().then(() => process.exit(0))));
